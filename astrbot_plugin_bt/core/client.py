"""BandoriTheater 宿主 HTTP 客户端（纯对接层，不包含剧本生成或渲染逻辑）。"""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urlparse

import httpx

DEFAULT_BASE_URL = "http://127.0.0.1:9882"
AI_MODES = {"staged", "agent", "single"}
MAX_429_RETRY_WAIT_SEC = 30.0


class HostError(Exception):
    """宿主请求失败或返回业务错误。"""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        code: str = "",
        retry_after: float | None = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.message = str(message or "未知错误")
        self.status = status
        self.code = str(code or "").strip()
        self.retry_after = retry_after
        self.details = details


def normalize_base_url(value: Any, default: str = DEFAULT_BASE_URL) -> str:
    raw = str(value or "").strip().rstrip("/")
    if not raw:
        raw = default
    if not re.match(r"^[a-z][a-z0-9+.-]*://", raw, re.IGNORECASE):
        raw = "http://" + raw
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise HostError("bt_api_url 必须是 http/https 地址")
    if parsed.username or parsed.password:
        raise HostError("bt_api_url 不能包含用户名或密码")
    if parsed.query or parsed.fragment:
        raise HostError("bt_api_url 不能包含查询串或锚点")
    if raw.endswith("/api/v1"):
        raw = raw[: -len("/api/v1")].rstrip("/")
    return raw


def _safe_segment(value: Any) -> str:
    raw = str(value or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", raw):
        raise HostError("任务 ID 无效")
    return raw


def safe_download_name(value: Any) -> str:
    """Extract a safe bare download filename from a filename, URL, or URL path."""
    raw = str(value or "").strip()
    if not raw:
        raise HostError("下载文件名无效")
    parsed_path = urlparse(raw).path if "://" in raw or raw.startswith("/") else raw
    decoded = unquote(parsed_path).replace("\\", "/")
    base = decoded.rsplit("/", 1)[-1].strip()
    if not base or base in {".", ".."} or base.startswith("."):
        raise HostError("下载文件名无效")
    seg = re.sub(r"[^A-Za-z0-9._-]+", "_", base).strip("-.")
    if not seg:
        raise HostError("下载文件名无效")
    return seg[:160]


def _parse_retry_after_header(raw: str | None) -> float | None:
    if raw is None:
        return None
    text = raw.strip()
    if re.fullmatch(r"\d+(?:\.\d+)?", text):
        return max(0.0, float(text))
    return None


def _timeout_for(timeout: float, connect_timeout: float) -> httpx.Timeout:
    total = max(1.0, float(timeout))
    connect = min(max(0.5, float(connect_timeout)), total)
    return httpx.Timeout(total, connect=connect, pool=connect, write=max(30.0, min(60.0, total)))


class BandoriHostClient:
    """BandoriTheater REST API 异步客户端。"""

    def __init__(
        self,
        base_url: Any = DEFAULT_BASE_URL,
        api_key: str = "",
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        connect_timeout: float = 15.0,
    ) -> None:
        self.base_url = normalize_base_url(base_url)
        self.api_key = str(api_key or "").strip()
        self._connect_timeout = max(0.5, float(connect_timeout))
        headers = {"accept": "application/json"}
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"
        kwargs: dict[str, Any] = {}
        if transport is not None:
            kwargs["transport"] = transport
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            headers=headers,
            timeout=_timeout_for(30.0, self._connect_timeout),
            follow_redirects=True,
            **kwargs,
        )

    async def close(self) -> None:
        await self._client.aclose()

    async def _request_json(
        self,
        method: str,
        path: str,
        *,
        json_body: dict[str, Any] | None = None,
        timeout: float = 30.0,
        max_429_retries: int = 2,
    ) -> dict[str, Any]:
        retries_left = max(0, int(max_429_retries))
        while True:
            try:
                resp = await self._client.request(
                    method,
                    path,
                    json=json_body,
                    timeout=_timeout_for(timeout, self._connect_timeout),
                )
            except asyncio.CancelledError:
                raise
            except httpx.TimeoutException as exc:
                raise HostError(f"连接宿主超时（>{timeout:g}s）", code="timeout") from exc
            except httpx.HTTPError as exc:
                raise HostError(f"连接宿主失败：{type(exc).__name__}", code="network") from exc

            status = resp.status_code
            if status >= 400:
                msg = f"HTTP {status}"
                code = ""
                retry_after = _parse_retry_after_header(resp.headers.get("retry-after"))
                details: Any = None
                try:
                    data = resp.json()
                except ValueError:
                    data = None
                if isinstance(data, dict):
                    err = data.get("error")
                    if isinstance(err, str) and err.strip():
                        msg = err.strip()[:400]
                    elif isinstance(err, dict):
                        msg = str(err.get("message") or msg)[:400]
                        code = str(err.get("code") or code or "").strip()
                    else:
                        msg = str(data.get("message") or msg)[:400]
                    body_code = data.get("code")
                    if body_code is not None and str(body_code).strip():
                        code = str(body_code).strip()
                    ra = data.get("retryAfterSec")
                    if isinstance(ra, (int, float)) and not isinstance(ra, bool) and ra >= 0:
                        retry_after = float(ra)
                    details = data.get("details")

                if status == 429 and retries_left > 0:
                    wait_sec = retry_after if retry_after is not None else 2.0
                    if wait_sec <= MAX_429_RETRY_WAIT_SEC:
                        retries_left -= 1
                        await asyncio.sleep(min(max(wait_sec, 0.05), MAX_429_RETRY_WAIT_SEC))
                        continue

                raise HostError(
                    f"HTTP {status}: {msg}" if not msg.startswith("HTTP ") else msg,
                    status=status,
                    code=code,
                    retry_after=retry_after,
                    details=details,
                )

            try:
                data = resp.json()
            except ValueError as exc:
                raise HostError(
                    f"宿主返回了非 JSON 响应（HTTP {status}）",
                    status=status,
                    code="invalid_json",
                ) from exc
            if not isinstance(data, dict):
                raise HostError(
                    "宿主返回了非 JSON 对象",
                    status=status,
                    code="invalid_json",
                )
            return data

    async def health(self) -> dict[str, Any]:
        return await self._request_json("GET", "/api/v1/health", timeout=15.0)

    async def generate_story(
        self,
        prompt: str,
        *,
        language: str = "cn",
        band_ids: list[int] | None = None,
        timeout: float = 600.0,
        mode: str | None = None,
        target_duration_sec: float | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"prompt": prompt, "language": language}
        if band_ids:
            body["bandIds"] = [int(b) for b in band_ids]
        if mode is not None and str(mode).strip() in AI_MODES:
            body["mode"] = str(mode).strip()
        if (
            target_duration_sec is not None
            and isinstance(target_duration_sec, (int, float))
            and not isinstance(target_duration_sec, bool)
            and target_duration_sec > 0
        ):
            body["targetDurationSec"] = target_duration_sec
        return await self._request_json(
            "POST", "/api/v1/story/generate", json_body=body, timeout=timeout
        )

    async def validate_story(self, story: dict[str, Any], *, timeout: float = 60.0) -> dict[str, Any]:
        return await self._request_json(
            "POST", "/api/v1/story/validate", json_body={"story": story}, timeout=timeout
        )

    async def submit_export(
        self, story: dict[str, Any], *, video: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"story": story}
        if isinstance(video, dict) and video:
            body["video"] = video
        return await self._request_json(
            "POST", "/api/v1/export", json_body=body, timeout=60.0
        )

    async def get_job(self, job_id: str) -> dict[str, Any]:
        seg = _safe_segment(job_id)
        return await self._request_json("GET", f"/api/v1/jobs/{seg}", timeout=20.0)

    async def cancel_job(self, job_id: str) -> dict[str, Any]:
        seg = _safe_segment(job_id)
        return await self._request_json(
            "POST", f"/api/v1/jobs/{seg}/cancel", timeout=15.0, max_429_retries=1
        )

    async def fetch_diagnostics(self, url_or_path: str, *, timeout: float = 20.0) -> dict[str, Any]:
        safe_name = safe_download_name(url_or_path)
        return await self._request_json(
            "GET", f"/api/v1/download/{quote(safe_name, safe='')}", timeout=timeout
        )

    async def wait_for_job(
        self,
        job_id: str,
        *,
        poll_interval: float = 3.0,
        timeout: float = 1800.0,
    ) -> dict[str, Any]:
        seg = _safe_segment(job_id)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + max(10.0, float(timeout))
        interval = max(0.5, float(poll_interval))
        while True:
            job = await self.get_job(seg)
            status = str(job.get("status") or "")
            if status in {"completed", "failed", "cancelled"}:
                return job
            if loop.time() >= deadline:
                raise HostError(f"等待导出任务 {seg} 超时", code="job_timeout")
            await asyncio.sleep(min(interval, max(0.05, deadline - loop.time())))

    async def download_file(self, filename: str, dest_path: Path, *, timeout: float = 300.0) -> Path:
        safe_name = safe_download_name(filename)
        dest = Path(dest_path)
        part = dest.with_name(dest.name + ".part")
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass

        url_path = f"/api/v1/download/{quote(safe_name, safe='')}"
        try:
            async with self._client.stream(
                "GET", url_path, timeout=_timeout_for(timeout, self._connect_timeout)
            ) as resp:
                if resp.status_code >= 400:
                    raise HostError(
                        f"下载失败 HTTP {resp.status_code}",
                        status=resp.status_code,
                        code="download_failed",
                    )
                written = 0
                with part.open("wb") as fh:
                    async for chunk in resp.aiter_bytes():
                        if chunk:
                            fh.write(chunk)
                            written += len(chunk)
                if written <= 0:
                    raise HostError("下载文件为空", status=resp.status_code, code="empty_download")
            os.replace(part, dest)
            return dest
        except asyncio.CancelledError:
            raise
        except HostError:
            raise
        except httpx.HTTPError as exc:
            raise HostError(f"下载失败：{type(exc).__name__}", code="network") from exc
        except OSError as exc:
            raise HostError(f"下载写入失败：{type(exc).__name__}", code="download_io") from exc
        finally:
            try:
                part.unlink(missing_ok=True)
            except OSError:
                pass
