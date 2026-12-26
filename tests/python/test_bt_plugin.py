"""AstrBot plugin unit tests (offline, stdlib unittest + httpx.MockTransport).

Run with:
    PYTHONDONTWRITEBYTECODE=1 python -B -m unittest discover -s tests/python -v

All temporary files/dirs live under <repo>/cache/ and are removed after each test.
AstrBot modules are stubbed in ``sys.modules`` so tests never touch a real AstrBot
installation or external source tree.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import logging
import sys
import tempfile
import types
import unittest
from pathlib import Path
from typing import Any, AsyncIterator, Callable

import httpx

REPO_ROOT = Path(__file__).resolve().parents[2]
REPO_CACHE = REPO_ROOT / "cache"
PLUGIN_SRC_DIR = (REPO_ROOT / "astrbot_plugin_bt").resolve()

_STAR_DATA_DIR: dict[str, Path] = {"path": REPO_CACHE}


def _install_fake_astrbot() -> None:
    if "astrbot.api.star" in sys.modules and "astrbot.core.star.filter.command" in sys.modules:
        return

    def mod(name: str) -> types.ModuleType:
        m = types.ModuleType(name)
        m.__path__ = []  # type: ignore[attr-defined]
        sys.modules[name] = m
        parent_name, _, child = name.rpartition(".")
        if parent_name in sys.modules:
            setattr(sys.modules[parent_name], child, m)
        return m

    mod("astrbot")
    api = mod("astrbot.api")
    comp = mod("astrbot.api.message_components")

    class Plain:
        def __init__(self, text: str) -> None:
            self.text = text

        def __repr__(self) -> str:
            return f"Plain({self.text!r})"

    class Video:
        def __init__(self, path: str) -> None:
            self.path = path

        @staticmethod
        def fromFileSystem(path: str) -> "Video":
            return Video(path)

    comp.Plain = Plain  # type: ignore[attr-defined]
    comp.Video = Video  # type: ignore[attr-defined]

    logger = logging.getLogger("test_bt_plugin")
    logger.addHandler(logging.NullHandler())
    api.AstrBotConfig = dict  # type: ignore[attr-defined]
    api.logger = logger  # type: ignore[attr-defined]

    ev_mod = mod("astrbot.api.event")
    ev_mod.AstrMessageEvent = object  # type: ignore[attr-defined]

    class _Filter:
        @staticmethod
        def command(_name: str, **_kwargs: Any) -> Callable[[Any], Any]:
            def deco(fn: Any) -> Any:
                return fn

            return deco

    ev_mod.filter = _Filter()  # type: ignore[attr-defined]

    star_mod = mod("astrbot.api.star")

    class Context:
        pass

    class Star:
        def __init__(self, context: Any) -> None:
            self.context = context

    star_mod.Context = Context  # type: ignore[attr-defined]
    star_mod.Star = Star  # type: ignore[attr-defined]

    mod("astrbot.core")
    mod("astrbot.core.star")
    mod("astrbot.core.star.filter")
    cmd_mod = mod("astrbot.core.star.filter.command")

    class GreedyStr(str):
        pass

    cmd_mod.GreedyStr = GreedyStr  # type: ignore[attr-defined]

    tools_mod = mod("astrbot.core.star.star_tools")

    class StarTools:
        @staticmethod
        def get_data_dir(*_args: Any) -> str:
            return str(_STAR_DATA_DIR["path"])

    tools_mod.StarTools = StarTools  # type: ignore[attr-defined]


_install_fake_astrbot()

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

client_mod = importlib.import_module("astrbot_plugin_bt.core.client")
plugin_mod = importlib.import_module("astrbot_plugin_bt.main")
BandoriHostClient = client_mod.BandoriHostClient
HostError = client_mod.HostError
normalize_base_url = client_mod.normalize_base_url
BandoriTheaterPlugin = plugin_mod.BandoriTheaterPlugin


class FakeEvent:
    def __init__(self, message: str = "", sender_id: str = "user-1") -> None:
        self._message = message
        self._sender_id = sender_id
        self.outputs: list[Any] = []

    def plain_result(self, text: str) -> dict[str, Any]:
        item = {"kind": "plain", "text": str(text)}
        self.outputs.append(item)
        return item

    def chain_result(self, chain: list[Any]) -> dict[str, Any]:
        item = {"kind": "chain", "chain": list(chain)}
        self.outputs.append(item)
        return item

    def get_message_str(self) -> str:
        return self._message

    def get_sender_id(self) -> str:
        return self._sender_id


class ContextWithDataDir:
    def __init__(self, data_dir: Path) -> None:
        self._data_dir = data_dir

    def get_data_dir(self) -> Path:
        return self._data_dir


class BareContext:
    """Context without get_data_dir (forces StarTools path)."""


class FailingStream(httpx.AsyncByteStream):
    def __init__(self, chunks: list[bytes], error: Exception) -> None:
        self._chunks = chunks
        self._error = error

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for c in self._chunks:
            yield c
        raise self._error


def make_client_with_transport(handler: Callable[[httpx.Request], Any]) -> Any:
    transport = httpx.MockTransport(handler)
    try:
        return BandoriHostClient(
            "http://host.local:9882", "test-key", transport=transport
        )
    except TypeError:
        c = BandoriHostClient("http://host.local:9882", "test-key")
        c._client = httpx.AsyncClient(
            transport=transport,
            base_url="http://host.local:9882",
            headers={"authorization": "Bearer test-key"},
        )
        return c


def base_story(story_id: str = "s-1", bg: str = "bg00053") -> dict[str, Any]:
    return {
        "format": "bandori.story-script/1",
        "id": story_id,
        "title": "测试短剧",
        "language": "cn",
        "meta": {},
        "appearCharacters": [
            {"characterId": 36, "costumeType": "036_casual-2023", "displayName": "灯"}
        ],
        "initial": {"bgId": bg},
        "beats": [],
    }


class FakeHost:
    """In-memory fake of BandoriHostClient used by plugin tests."""

    def __init__(self) -> None:
        self.generate_calls: list[dict[str, Any]] = []
        self.validate_calls: list[dict[str, Any]] = []
        self.submit_calls: list[dict[str, Any]] = []
        self.cancel_calls: list[str] = []
        self.download_calls: list[tuple[str, str]] = []
        self.closed = False
        self.health_data: dict[str, Any] = {
            "status": "ok",
            "authenticated": True,
            "activeExports": 3,
            "queuedExports": 2,
            "pendingExports": 5,
            "assets": {
                "cacheDir": "/app/cache",
                "cubism2SdkPresent": True,
                "fontPresent": True,
            },
            "llm": {"configured": True},
            "tts": {"provider": "irodori", "configured": True},
            "rustExporter": {"available": True, "mode": "cli"},
        }
        self.generate_hook: Callable[..., Any] | None = None
        self.wait_hook: Callable[..., Any] | None = None
        self.validate_response: dict[str, Any] = {
            "valid": True,
            "repairedStory": base_story("s-fixed", "bg00001"),
            "diagnostics": [],
        }
        self.job_response: dict[str, Any] = {
            "jobId": "job-1",
            "status": "completed",
            "outputFile": "job-1.mp4",
        }

    async def close(self) -> None:
        self.closed = True

    async def health(self) -> dict[str, Any]:
        return self.health_data

    async def generate_story(
        self, prompt: str, **kwargs: Any
    ) -> dict[str, Any]:
        self.generate_calls.append({"prompt": prompt, **kwargs})
        if self.generate_hook is not None:
            return await self.generate_hook(prompt, **kwargs)
        return {"story": base_story(), "diagnostics": [], "ragHits": []}

    async def validate_story(self, story: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        self.validate_calls.append(story)
        return self.validate_response

    async def submit_export(self, story: dict[str, Any]) -> dict[str, Any]:
        self.submit_calls.append(story)
        return {"jobId": "job-1", "status": "queued"}

    async def wait_for_job(self, job_id: str, **kwargs: Any) -> dict[str, Any]:
        if self.wait_hook is not None:
            return await self.wait_hook(job_id, **kwargs)
        return dict(self.job_response)

    async def cancel_job(self, job_id: str) -> dict[str, Any]:
        self.cancel_calls.append(job_id)
        return {"jobId": job_id, "cancelled": True, "status": "cancelled"}

    async def fetch_diagnostics(self, url_or_path: str, **kwargs: Any) -> dict[str, Any]:
        return {"warnings": []}

    async def download_file(
        self, filename: str, dest_path: Path, **kwargs: Any
    ) -> Path:
        self.download_calls.append((filename, str(dest_path)))
        dest = Path(dest_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"fake-mp4-bytes")
        return dest


async def drain_gen(agen: Any, timeout: float = 3.0) -> list[Any]:
    items: list[Any] = []

    async def _collect() -> None:
        async for item in agen:
            items.append(item)

    await asyncio.wait_for(_collect(), timeout=timeout)
    return items


class TempDirTestCase(unittest.TestCase):
    def setUp(self) -> None:
        REPO_CACHE.mkdir(parents=True, exist_ok=True)
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="bt-py-test-", dir=str(REPO_CACHE)))
        self.addCleanup(self._cleanup_tmp)
        self._old_star_dir = _STAR_DATA_DIR["path"]
        _STAR_DATA_DIR["path"] = self.tmp_dir / "star-data"

    def _cleanup_tmp(self) -> None:
        _STAR_DATA_DIR["path"] = self._old_star_dir
        import shutil

        shutil.rmtree(self.tmp_dir, ignore_errors=True)


class HostClientTests(unittest.IsolatedAsyncioTestCase):
    def test_normalize_base_url_rules(self) -> None:
        self.assertEqual(
            normalize_base_url("host.local:9882/api/v1/"), "http://host.local:9882"
        )
        with self.assertRaises(HostError):
            normalize_base_url("http://user:pass@host:9882")
        with self.assertRaises(HostError):
            normalize_base_url("ftp://host:21")

    async def test_generate_timeout_keeps_connect_bounded_and_forwards_mode_duration(self) -> None:
        seen: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append(request)
            return httpx.Response(
                200, json={"story": base_story(), "diagnostics": [], "ragHits": []}
            )

        client = make_client_with_transport(handler)
        try:
            await client.generate_story(
                "测试场景", timeout=600.0, mode="single", target_duration_sec=45
            )
        finally:
            await client.close()
        self.assertEqual(len(seen), 1)
        ext_timeout = seen[0].extensions.get("timeout", {})
        self.assertLessEqual(float(ext_timeout.get("connect", 999)), 15.0)
        self.assertGreaterEqual(float(ext_timeout.get("read", 0)), 590.0)
        sent_body = json.loads(seen[0].content.decode("utf-8"))
        self.assertEqual(sent_body.get("mode"), "single")
        self.assertEqual(sent_body.get("targetDurationSec"), 45)

    async def test_error_body_string_format_code_retry_after_and_429_retry(self) -> None:
        attempts = 0

        def handler_429(request: httpx.Request) -> httpx.Response:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                return httpx.Response(
                    429,
                    headers={"Retry-After": "0.2"},
                    json={"error": "导出队列已满", "code": "queue_full", "retryAfterSec": 0.2},
                )
            return httpx.Response(200, json={"jobId": "j-2", "status": "queued"})

        client = make_client_with_transport(handler_429)
        try:
            accepted = await client.submit_export(base_story())
            self.assertEqual(accepted["jobId"], "j-2")
            self.assertEqual(attempts, 2)
        finally:
            await client.close()

        # Exhausted 429 raises HostError with string error field and code.
        def always_429(_req: httpx.Request) -> httpx.Response:
            return httpx.Response(
                429,
                json={"error": "导出队列已满", "code": "queue_full", "retryAfterSec": 0.01},
            )

        c2 = make_client_with_transport(always_429)
        try:
            with self.assertRaises(HostError) as ctx:
                await c2._request_json("GET", "/api/v1/jobs/x", timeout=5.0)
            self.assertEqual(ctx.exception.code, "queue_full")
            self.assertIn("导出队列已满", ctx.exception.message)
            self.assertNotIn('"code"', ctx.exception.message)
        finally:
            await c2.close()

        # Legacy nested error object still works.
        c3 = make_client_with_transport(
            lambda _r: httpx.Response(
                400, json={"error": {"message": "bad story", "code": "invalid_request"}}
            )
        )
        try:
            with self.assertRaises(HostError) as ctx3:
                await c3._request_json("GET", "/api/v1/jobs/x", timeout=5.0)
            self.assertEqual(ctx3.exception.code, "invalid_request")
            self.assertIn("bad story", ctx3.exception.message)
        finally:
            await c3.close()

    async def test_http_200_non_json_raises_host_error_and_timeouts_typed(self) -> None:
        client = make_client_with_transport(
            lambda _r: httpx.Response(200, text="<html>proxy landing page</html>")
        )
        try:
            with self.assertRaises(HostError):
                await client.health()
        finally:
            await client.close()

        def timeout_handler(_req: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("read timed out")

        ct = make_client_with_transport(timeout_handler)
        try:
            with self.assertRaises(HostError) as ctx:
                await ct.health()
            self.assertEqual(ctx.exception.code, "timeout")
        finally:
            await ct.close()

    async def test_cancel_and_validate_endpoints_and_safe_job_id(self) -> None:
        calls: list[tuple[str, str]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append((request.method, request.url.path))
            return httpx.Response(200, json={"jobId": "abc", "cancelled": True, "status": "cancelled"})

        client = make_client_with_transport(handler)
        try:
            await client.cancel_job("job-xyz")
            await client.validate_story(base_story())
            with self.assertRaises(HostError):
                await client.get_job("../admin")
        finally:
            await client.close()
        self.assertIn(("POST", "/api/v1/jobs/job-xyz/cancel"), calls)
        self.assertIn(("POST", "/api/v1/story/validate"), calls)

    async def test_download_atomic_preserves_existing_file_on_midstream_failure(self) -> None:
        with tempfile.TemporaryDirectory(dir=str(REPO_CACHE)) as tmp:
            dest = Path(tmp) / "out.mp4"
            dest.write_bytes(b"OLD-CONTENT")

            client = make_client_with_transport(
                lambda _r: httpx.Response(
                    200,
                    stream=FailingStream(
                        [b"new-partial-bytes"],
                        httpx.ReadError("connection dropped mid-body"),
                    ),
                )
            )
            try:
                with self.assertRaises(HostError):
                    await client.download_file("out.mp4", dest, timeout=10.0)
            finally:
                await client.close()
            self.assertEqual(dest.read_bytes(), b"OLD-CONTENT")
            leftovers = [p.name for p in Path(tmp).iterdir() if p.name != "out.mp4"]
            self.assertEqual(leftovers, [])

    async def test_download_atomic_success_and_url_input(self) -> None:
        seen_paths: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen_paths.append(request.url.path)
            return httpx.Response(200, content=b"complete-video-bytes")

        with tempfile.TemporaryDirectory(dir=str(REPO_CACHE)) as tmp:
            dest = Path(tmp) / "video.mp4"
            client = make_client_with_transport(handler)
            try:
                out = await client.download_file(
                    "/api/v1/download/video.mp4?token=x", dest, timeout=10.0
                )
            finally:
                await client.close()
            self.assertEqual(Path(out).read_bytes(), b"complete-video-bytes")
            self.assertEqual(seen_paths, ["/api/v1/download/video.mp4"])
            self.assertFalse(Path(str(dest) + ".part").exists())


class PluginTests(TempDirTestCase, unittest.IsolatedAsyncioTestCase):
    async def make_plugin(self, **overrides: Any) -> tuple[Any, FakeHost, Path]:
        cfg: dict[str, Any] = {
            "bt_api_url": "http://127.0.0.1:9882",
            "api_key": "k",
            "poll_interval_seconds": 0.5,
            "user_cooldown_seconds": 0,
        }
        cfg.update(overrides)
        ctx = ContextWithDataDir(self.tmp_dir / "plugin-data")
        plugin = BandoriTheaterPlugin(ctx, cfg)
        original_host = plugin.host
        try:
            await original_host.close()
        except Exception:
            pass
        fake = FakeHost()
        plugin.host = fake

        async def cleanup() -> None:
            try:
                await plugin.terminate()
            except Exception:
                pass

        self.addAsyncCleanup(cleanup)
        return plugin, fake, Path(plugin._out_dir)

    async def test_init_bad_url_and_bad_numbers_do_not_crash(self) -> None:
        plugin, _fake, _out = await self.make_plugin(
            bt_api_url="http://user:pass@evil",
            story_timeout="not-a-number",
            max_concurrent_requests=-3,
            max_prompt_chars="bad",
            user_cooldown_seconds=float("nan"),
        )
        self.assertTrue(plugin.base_url.startswith("http://"))
        self.assertGreaterEqual(plugin.story_timeout, 30)
        self.assertGreaterEqual(plugin.max_prompt_chars, 20)

    async def test_data_dir_prefers_star_tools_and_never_source_dir(self) -> None:
        star_dir = _STAR_DATA_DIR["path"]
        star_dir.mkdir(parents=True, exist_ok=True)
        ctx = BareContext()  # no get_data_dir
        d = plugin_mod._data_dir(ctx)
        resolved = Path(d).resolve()
        self.assertFalse(str(resolved).startswith(str(PLUGIN_SRC_DIR)))
        self.assertTrue(str(resolved).startswith(str(star_dir.resolve())))

    async def test_cmd_status_reads_top_level_health_fields_and_redaction(self) -> None:
        plugin, fake, _ = await self.make_plugin()
        ev = FakeEvent()
        await drain_gen(plugin.cmd_status(ev))
        text = "\n".join(o["text"] for o in ev.outputs)
        self.assertIn("3", text)
        self.assertIn("2", text)
        self.assertNotIn("None", text)

        fake.health_data = dict(fake.health_data, authenticated=False)
        fake.health_data["assets"] = dict(fake.health_data["assets"], cacheDir="")
        ev2 = FakeEvent()
        await drain_gen(plugin.cmd_status(ev2))
        text2 = "\n".join(o["text"] for o in ev2.outputs)
        self.assertTrue("脱敏" in text2 or "未认证" in text2 or "api_key" in text2)

    async def test_multiline_prompt_recovered_from_message_string(self) -> None:
        plugin, fake, _ = await self.make_plugin()
        raw_msg = "/bt生成 香澄和有咲在仓库吵架\n有咲转身要走\n香澄追上去道歉"
        ev = FakeEvent(message=raw_msg)
        # Simulate AstrBot passing only the first line into `prompt` parameter.
        items = await drain_gen(plugin.cmd_generate(ev, "香澄和有咲在仓库吵架"))
        self.assertTrue(any(i["kind"] == "chain" for i in items))
        self.assertEqual(len(fake.generate_calls), 1)
        self.assertEqual(
            fake.generate_calls[0]["prompt"],
            "香澄和有咲在仓库吵架\n有咲转身要走\n香澄追上去道歉",
        )

    async def test_semaphore_and_queue_counter_released_before_final_yield(self) -> None:
        plugin, fake, out_dir = await self.make_plugin(max_concurrent_requests=1)
        ev1 = FakeEvent(message="")
        g1 = plugin.cmd_generate(ev1, "任务一")
        first = await asyncio.wait_for(anext(g1), timeout=2.0)
        self.assertEqual(first["kind"], "plain")
        second = await asyncio.wait_for(anext(g1), timeout=2.0)
        self.assertEqual(second["kind"], "chain")
        # Generator is now suspended at final yield: lock must already be free!
        self.assertFalse(plugin._sem.locked())

        ev2 = FakeEvent(message="")
        g2 = plugin.cmd_generate(ev2, "任务二")
        items2 = await drain_gen(g2, timeout=2.0)
        self.assertTrue(any(i["kind"] == "chain" for i in items2))

        await g1.aclose()
        # After generator resumes past final yield / closes, local mp4 is cleaned up.
        remaining_videos = list(out_dir.glob("*.mp4")) if out_dir.exists() else []
        self.assertEqual(remaining_videos, [])

    async def test_bounded_queue_rejects_excess_and_cooldown_per_user(self) -> None:
        plugin, fake, _ = await self.make_plugin(
            max_concurrent_requests=1, max_queue_size=0, user_cooldown_seconds=0
        )
        gate = asyncio.Event()
        started = asyncio.Event()

        async def slow_generate(prompt: str, **kwargs: Any) -> dict[str, Any]:
            started.set()
            await gate.wait()
            return {"story": base_story(), "diagnostics": []}

        fake.generate_hook = slow_generate
        g1 = plugin.cmd_generate(FakeEvent(), "任务1")
        task1 = asyncio.create_task(drain_gen(g1, timeout=3.0))
        try:
            await asyncio.wait_for(started.wait(), timeout=2.0)

            ev_overflow = FakeEvent()
            items_overflow = await drain_gen(
                plugin.cmd_generate(ev_overflow, "任务2"), timeout=0.8
            )
            self.assertEqual(len(items_overflow), 1)
            self.assertEqual(items_overflow[0]["kind"], "plain")
            self.assertIn("排队", items_overflow[0]["text"])
        finally:
            gate.set()
            try:
                rest1 = await asyncio.wait_for(task1, timeout=2.0)
            except Exception:
                rest1 = []
        self.assertTrue(rest1)

        # Cooldown per user.
        plugin2, fake2, _ = await self.make_plugin(user_cooldown_seconds=60)
        r_first = await drain_gen(plugin2.cmd_generate(FakeEvent(sender_id="u1"), "甲"), timeout=2.0)
        self.assertTrue(any(i["kind"] == "chain" for i in r_first))
        ev_cd = FakeEvent(sender_id="u1")
        r_cd = await drain_gen(plugin2.cmd_generate(ev_cd, "乙"), timeout=2.0)
        self.assertEqual(len(r_cd), 1)
        self.assertEqual(r_cd[0]["kind"], "plain")
        self.assertEqual(len(fake2.generate_calls), 1)
        # Different user unaffected.
        r_other = await drain_gen(
            plugin2.cmd_generate(FakeEvent(sender_id="u2"), "丙"), timeout=2.0
        )
        self.assertTrue(any(i["kind"] == "chain" for i in r_other))

    async def test_timeout_cancels_remote_job_and_cancel_propagates(self) -> None:
        plugin, fake, _ = await self.make_plugin(user_cooldown_seconds=0)

        async def timeout_wait(job_id: str, **kwargs: Any) -> dict[str, Any]:
            raise HostError("等待导出任务超时", code="job_timeout")

        fake.wait_hook = timeout_wait
        items = await drain_gen(plugin.cmd_generate(FakeEvent(), "会超时"), timeout=2.0)
        self.assertTrue(any("失败" in i.get("text", "") for i in items))
        self.assertEqual(fake.cancel_calls, ["job-1"])
        self.assertEqual(plugin._active_job_ids, set())

        # Cancellation mid-render must cancel remote job and re-raise CancelledError.
        fake2_host_cancel_before = len(fake.cancel_calls)
        entered_wait = asyncio.Event()

        async def hanging_wait(job_id: str, **kwargs: Any) -> dict[str, Any]:
            entered_wait.set()
            await asyncio.sleep(30)
            return {}

        fake.wait_hook = hanging_wait
        task = asyncio.create_task(drain_gen(plugin.cmd_generate(FakeEvent(), "取消我")))
        await asyncio.wait_for(entered_wait.wait(), timeout=2.0)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=3.0)
        await asyncio.sleep(0.05)
        self.assertGreater(len(fake.cancel_calls), fake2_host_cancel_before)
        self.assertNotIn("job-1", plugin._active_job_ids)

    async def test_story_error_diagnostics_trigger_validate_and_use_repaired(self) -> None:
        plugin, fake, _ = await self.make_plugin()
        broken = base_story("broken", "bg99999")
        fixed = base_story("fixed-ok", "bg00001")

        async def gen_with_errors(prompt: str, **kwargs: Any) -> dict[str, Any]:
            return {
                "story": broken,
                "diagnostics": [
                    {"severity": "ERROR", "code": "VALID_ASSETS", "message": "未知背景"}
                ],
            }

        fake.generate_hook = gen_with_errors
        fake.validate_response = {
            "valid": True,
            "diagnostics": [{"severity": "ERROR", "code": "VALID_ASSETS", "message": "未知背景"}],
            "repairedDiagnostics": [],
            "repairedStory": fixed,
        }
        items = await drain_gen(plugin.cmd_generate(FakeEvent(), "修剧本"), timeout=2.0)
        self.assertTrue(any(i["kind"] == "chain" for i in items))
        self.assertEqual(len(fake.validate_calls), 1)
        self.assertEqual(fake.submit_calls, [fixed])

        # Unrepairable -> do NOT submit export, yield failure.
        fake2_plugin = (await self.make_plugin())[0]
        fake2 = fake2_plugin.host
        fake2.generate_hook = gen_with_errors
        fake2.validate_response = {"valid": False, "diagnostics": [], "repairedStory": None}
        items2 = await drain_gen(
            fake2_plugin.cmd_generate(FakeEvent(), "修不好"), timeout=2.0
        )
        self.assertEqual(len(fake2.submit_calls), 0)
        self.assertTrue(any(i["kind"] == "plain" and "失败" in i["text"] for i in items2))

    async def test_download_url_fallback_and_warnings_in_caption(self) -> None:
        plugin, fake, _ = await self.make_plugin()
        fake.job_response = {
            "jobId": "job-1",
            "status": "completed",
            "downloadUrl": "/api/v1/download/job-1.mp4",
            "diagnosticsUrl": "/api/v1/download/job-1.diagnostics.json",
        }
        orig_fetch = fake.fetch_diagnostics

        async def fetch_warnings(_url: str, **kwargs: Any) -> dict[str, Any]:
            return {"warnings": ["w1", "w2"]}

        fake.fetch_diagnostics = fetch_warnings  # type: ignore[method-assign]
        items = await drain_gen(plugin.cmd_generate(FakeEvent(), "带警告"), timeout=2.0)
        chain_items = [i for i in items if i["kind"] == "chain"]
        self.assertTrue(chain_items)
        plain_texts = [
            seg.text
            for seg in chain_items[0]["chain"]
            if hasattr(seg, "text")
        ]
        self.assertTrue(any("2" in t and "警告" in t for t in plain_texts))
        fake.fetch_diagnostics = orig_fetch  # type: ignore[method-assign]

    async def test_unexpected_exception_message_does_not_leak_raw_details(self) -> None:
        plugin, fake, _ = await self.make_plugin()

        async def boom(prompt: str, **kwargs: Any) -> dict[str, Any]:
            raise RuntimeError("C:/private/secrets/token-file.json stack detail")

        fake.generate_hook = boom
        items = await drain_gen(plugin.cmd_generate(FakeEvent(), "炸一下"), timeout=2.0)
        user_texts = [i.get("text", "") for i in items]
        self.assertFalse(any("token-file.json" in t for t in user_texts))

    async def test_terminate_cancels_active_jobs_and_closes_client(self) -> None:
        plugin, fake, _ = await self.make_plugin()
        plugin._active_job_ids.update({"job-a", "job-b"})
        await plugin.terminate()
        self.assertTrue(fake.closed)
        self.assertEqual(sorted(fake.cancel_calls), ["job-a", "job-b"])


if __name__ == "__main__":
    unittest.main()
