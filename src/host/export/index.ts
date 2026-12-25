/**
 * `src/host/export/` barrel — FFmpeg resolution/filters, the native exporter
 * wrapper and the parallel `SegmentCoordinator`.
 *
 * - `ffmpeg`             `BANDORI_FFMPEG_PATH` -> `ffmpeg-static` -> `PATH`
 *                        lookup, the FFmpeg 7.0.2-safe BT.709 filter chain,
 *                        4-layer VUI colour tags and CPU/QSV/VAAPI/NVENC args.
 * - `rustExporter`       `bandori-export-napi.node` (optional) -> `bandori-export-rs`
 *                        CLI (1-line JSON stdout) -> `none`.
 * - `segmentCoordinator` 3-phase parallel segments: single-pass prepare,
 *                        `plan-segments`, parallel render, `concat-mix`.
 */
export * from './adapter.js';
export * from './ffmpeg.js';
export * from './rustExporter.js';
export * from './segmentCoordinator.js';
