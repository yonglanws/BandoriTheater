# Third-Party Notices

BandoriTheater is licensed under the **GNU General Public License v3.0 (`GPL-3.0-only`)** (see
[LICENSE](LICENSE)). It is an original clean-room implementation that copies no source code from
other GPL-3.0, AGPL-3.0, or MPL-2.0 projects and bundles no proprietary SDK binaries or copyrighted
game media. Its npm runtime dependencies (listed below) use GPL-3.0-compatible permissive licenses.

## Runtime dependencies (npm)

| Package                                                 | License            | Role                                                              |
| ------------------------------------------------------- | ------------------ | ----------------------------------------------------------------- |
| `pixi.js` `7.4.3`                                       | MIT                | WebGL stage renderer                                              |
| `pixi-live2d-display-lipsyncpatch`                      | MIT                | Live2D Cubism 2.1 display plugin (`/cubism2` entry)               |
| `@pixi/unsafe-eval`                                     | MIT                | PixiJS v7 CSP helper                                              |
| `zod`                                                   | MIT                | Runtime schema validation                                         |
| `express`, `ws`, `js-yaml`, `tslog`, `ffmpeg-static`    | MIT                | Host server, WebSocket hub, config, logging, FFmpeg fallback      |
| `@sinonjs/fake-timers`, `fontfaceobserver`, `mp4-muxer` | BSD-3-Clause / MIT | Deterministic 60 Hz clock, font warm-up, optional WebCodecs muxer |

## Operator-supplied assets (never committed)

These are **not** distributed with this repository and must be placed by the operator into the
gitignored `cache/` directory:

- **Live2D Cubism SDK for Web 2.1** (`cache/sdk/live2d.min.js`) — Live2D Inc. proprietary license.
  Required for `.moc` (Cubism 2.1) playback. Cubism 4/5 (`live2dcubismcore.min.js`) is optional and
  only lazy-loaded when a `.moc3` header is detected.
- **BanG Dream! / Craft Egg / Bushiroad media** — `.moc`, `.mtn`, `.exp.json`, `physics.json`,
  backgrounds, BGM, SE, voices and GBP scenario `.asset` JSONs. Downloaded politely at runtime from
  Bestdori into `cache/`; all rights remain with their respective owners.
- **Fonts** — `JiangChengYuanTi_500W.ttf` (SIL Open Font License 1.1), optional fallback
  `ResourceHanRoundedCN-Regular.ttf` (SIL OFL 1.1). Stored in gitignored `cache/fonts/`.
  `OPPOSans-R.ttf` is never referenced (proprietary license, missing kana coverage).

## Research references (read-only, no code copied)

`docs/research/01`–`05` describe observed behaviour of other projects (MSST — GPL-3.0;
OurNotes — AGPL-3.0-only; `webgal-mygo` — MPL-2.0; `bestdori-live2d-downloader` — MIT) purely as
behavioural specifications for this clean-room implementation.
