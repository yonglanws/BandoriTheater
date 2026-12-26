---
name: bandori-theater
description: >-
  Generate BanG Dream! (Poppin'Party / Afterglow / PasuPare / Roselia / HHW /
  Morfonica / RAS / MyGO!!!!! / Ave Mujica) Live2D story videos, import/export
  19-key GBP scenarios, and query the BandoriTheater REST + SSE host API.
---

# BandoriTheater Skill

Use this skill when interacting with a running **BandoriTheater** host (default `http://127.0.0.1:9882`).

## Auth First (before any protected endpoint)

- When the host has `BANDORI_API_KEY` configured, send `Authorization: Bearer <key>` on every `/api/v1/*` request.
- `GET /api/v1/health` returns HTTP `200` even for unauthenticated callers, with a **redacted** body. Check `health.authenticated`:
  - `true`: full snapshot (or `authenticated` omitted on legacy hosts with non-empty `assets.cacheDir`).
  - `false` (or legacy `assets.cacheDir === ""`): redacted anonymous view (`cubism2SdkPresent` / `fontPresent` are forced to `false`, `cacheDir` to `""`) — do not mistake this for missing SDK/font or broken host; fix `BANDORI_API_KEY` / Bearer header first.

## Core Invariants

- Never add `camera` beats when authoring AI stories (fixed `1.0×` framing).
- Floating `emotionIcon` sticker prompts are disabled in AI generation (GBP import / manual stories may still contain official beats).
- Keep at most **2 characters simultaneously onstage** (solo slot `4`, duo slots `3` and `7`).
- Mark parenthetical inner monologues `（……）` with `lipSyncMode: 2` (audio plays, mouth closed).
- Represent silence BGM as `bgm: null` (exports to GBP `"00_Muon"`).

## Workflow

1. **Check host health**: `GET /api/v1/health` (see Auth First above)
   - Real fields: top-level `status`, `draining`, `activeExports`, `queuedExports`, `pendingExports`; nested `assets.cubism2SdkPresent` / `assets.fontPresent` / `assets.catalogReady`, `llm.configured`, `tts.provider` / `tts.configured`, `rustExporter.available` / `rustExporter.mode`, `renderPool.busy` / `renderPool.concurrency`.
   - There is **no** top-level `cubism2SdkPresent` / `fontPresent`, **no** `rag` field, and **no** `queue` object in `/health`.
2. **Generate a story**: `POST /api/v1/story/generate` (`{ "prompt": "...", "language": "cn", "bandIds": [45], "mode": "staged", "targetDurationSec": 180 }` all optional except `prompt`)
   - Returns `200 { story, diagnostics, ragHits }` (`diagnostics[].severity` is `"ERROR" | "WARN" | "INFO"`). `503 missing_sdk` when LLM unconfigured, `503 draining` while draining.
   - `mode` (`staged` | `agent` | `single`) overrides host `ai.pipeline` for this request (`ai.pipeline` default `staged`):
     - `staged`: 4-pass `longStory` harness when catalog has `backgrounds` and `outfits` (polish / voice-direction / director-review controlled by host `ai.enable*` flags), else base `staged.ts` 4-stage pipeline. `targetDurationSec` drives target line count / duration.
     - `agent`: 11-tool agent loop with lint/repair gate before finalizing; supports `targetDurationSec`.
     - `single`: single-pass generation; supports `targetDurationSec`.
   - **Revision**: `POST /api/v1/story/revise` with `{ "story": ..., "instruction": "..." }` -> `{ story, diagnostics }`.
   - **Disconnect / cancel**: closing the HTTP connection before the response completes aborts the server-side `AbortSignal` for `generate` and `revise` and stops downstream LLM requests.
   - **Validate manually anytime**: `POST /api/v1/story/validate` (alias `/api/v1/story/lint`) with `{ "story": ... }`:
     - Returns `200 { valid, diagnostics, repairedDiagnostics?, repairedStory? }`.
     - `diagnostics` always describes the **submitted** story (so original errors are never hidden).
     - When submitted story fails lint, deterministic repair runs: `repairedStory` and `repairedDiagnostics` are returned and `valid` reports whether `repairedStory` passes lint. Use `repairedStory` for export when `repairedStory` is present and `valid` is `true` (inspect `repairedDiagnostics` for remaining warnings). `repairedStory` is omitted when the submitted story already passed lint.
   - **GBP 19-key interop**: `POST /api/v1/story/import-gbp` and `POST /api/v1/story/export-gbp`.
3. **Export MP4**: `POST /api/v1/export` with `{ "story": ..., "video"?: {...}, "priority"?: number }`
   - Returns `202 { jobId, status: "queued", statusUrl, eventsUrl, cancelUrl }` (`width` / `height` must be divisible by `4`; `429 queue_full` when queue is full).
   - Poll `GET /api/v1/jobs/:id` -> `{ jobId, status: "queued"|"preparing"|"rendering"|"encoding"|"completed"|"failed"|"cancelled", phase, progress, frame, totalFrames, queuePosition?, elapsedSec, error?, outputFile?, downloadUrl?, diagnosticsUrl? }` (`error` is a string).
   - Poll DTO does **not** include warnings: read `warnings` array from `diagnosticsUrl` (`GET` with Bearer) or listen to SSE `GET /api/v1/jobs/:id/events` (`warning` events).
   - Cancel: `POST` to `cancelUrl` (`/api/v1/jobs/:id/cancel`) -> `{ jobId, cancelled, status }`.
   - Download output: `GET /api/v1/download/:filename` (supports HTTP `Range`, requires Bearer when `apiKey` is set).
4. **Error Handling & Hygiene**:
   - Error bodies are `{ "error": "<message string>", "code": "<code>", "retryAfterSec"?, "details"? }` (`error` is a string, not an object).
   - Respect `429 rate_limited` / `429 queue_full` and `Retry-After` header or `retryAfterSec` body field before retrying.
   - Never print or commit API keys, `.env`, `config.yaml`, `cache/`, `output/`, or game media assets.
