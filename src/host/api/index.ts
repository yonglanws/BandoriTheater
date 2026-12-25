/**
 * `src/host/api/` barrel — Express 5 REST + SSE HTTP server.
 *
 * - `sse`      per-job ring buffer (last 128 events), `Last-Event-ID` replay,
 *              15 s `: ping` heartbeat and terminal-event stream closing.
 * - `server`   `/api/v1/*` routes with dependency-injected services, Bearer
 *              auth, 10 req/60 s rate limit, traversal-safe static/cache
 *              serving and the token-guarded `/bridge/rs-stream` WS upgrade.
 */
export * from './server.js';
export * from './sse.js';
