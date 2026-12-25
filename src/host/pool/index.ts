/**
 * `src/host/pool/` barrel — direct Chromium launch + render worker pool.
 *
 * - `chromiumLauncher`  binary discovery, single 256 MiB `/dev/shm` threshold,
 *                       direct spawn and HTTP-only DevTools target control
 *                       (`PUT /json/new`, `GET /json/close/<id>`).
 * - `renderPool`        worker slots (default concurrency 1), memory/cgroup
 *                       guardrails, graceful WS reconnect window, cancellation
 *                       and the `canUseParallelSegments` gate.
 */
export * from './chromiumLauncher.js';
export * from './renderPool.js';
