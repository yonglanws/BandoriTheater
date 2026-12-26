# syntax=docker/dockerfile:1.7
#
# BandoriTheater — multi-stage image
#
#   node-builder : Node 24 — `npm ci`, host `tsc` build, Vite renderer build
#   rust-builder : Rust 1.98 — native/bandori-export-rs workspace (release)
#   runtime      : Ubuntu 24.04 — ffmpeg + VAAPI (libva, intel-media-va-driver)
#                  + Playwright full Chromium (/ms-playwright, never headless shell),
#                  unprivileged `bandori` user (uid 10001)
#
# Chromium is spawned directly (no Playwright runtime dependency in Node).
# `/dev/shm` is sized by compose (`shm_size: 2gb`) so the single 256 MiB
# threshold in `src/host/pool/chromiumLauncher.ts` keeps
# `--disable-dev-shm-usage` off in the default deployment.

# ---------------------------------------------------------------------------
# Stage 1 — Node 24 build
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim AS node-builder

WORKDIR /app

ENV npm_config_fund=false \
    npm_config_audit=false \
    npm_config_update_notifier=false

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build:host \
 && npm run build:web \
 && npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage 2 — Rust 1.98 native exporter
# ---------------------------------------------------------------------------
FROM rust:1.98-bookworm AS rust-builder

WORKDIR /app

COPY native ./native

# Builds the 7-crate workspace (bandori-cli + bandori-napi) and collects the
# release artifacts for the runtime stage.
RUN set -eux; \
    cargo build --release --manifest-path native/bandori-export-rs/Cargo.toml -p bandori-cli -p bandori-napi; \
    mkdir -p /out; \
    cp -v native/bandori-export-rs/target/release/bandori-export-rs /out/; \
    cp -v native/bandori-export-rs/target/release/libbandori_napi.so /out/libbandori_napi.so; \
    cp -v native/bandori-export-rs/target/release/libbandori_napi.so /out/bandori-export-napi.node

# ---------------------------------------------------------------------------
# Stage 3 — Ubuntu 24.04 runtime
# ---------------------------------------------------------------------------
FROM ubuntu:24.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    # glibc arena cap: keeps multi-threaded NV12/PBO buffers from bloating RSS
    MALLOC_ARENA_MAX=2 \
    MALLOC_MMAP_THRESHOLD_=131072 \
    BANDORI_HOST=0.0.0.0 \
    BANDORI_PORT=9882 \
    BANDORI_CACHE_DIR=/app/cache \
    BANDORI_OUTPUT_DIR=/app/output \
    BANDORI_CONFIG_PATH=/app/config/config.yaml \
    # Full Playwright Chromium binary (auto-discovered by chromiumLauncher.ts,
    # avoiding Ubuntu 24.04's snap transitional `chromium` apt shim).
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    BANDORI_RUST_CLI_PATH=/app/native-bin/bandori-export-rs \
    BANDORI_RUST_NAPI_PATH=/app/native-bin/bandori-export-napi.node

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      tini \
      ffmpeg \
      libva2 \
      libva-drm2 \
      vainfo \
      intel-media-va-driver \
      mesa-va-drivers \
      libegl1 \
      libgl1 \
      libgles2 \
      libgbm1 \
      libvulkan1 \
      libnss3 \
      libnspr4 \
      libatk1.0-0t64 \
      libatk-bridge2.0-0t64 \
      libcups2t64 \
      libdrm2 \
      libxkbcommon0 \
      libxcomposite1 \
      libxdamage1 \
      libxfixes3 \
      libxrandr2 \
      libasound2t64 \
      libpango-1.0-0 \
      libcairo2 \
      libx11-6 \
      libxcb1 \
      libxext6 \
      fonts-noto-cjk \
 && rm -rf /var/lib/apt/lists/* \
 && fc-cache -f

# Node 24 runtime (Ubuntu 24.04's apt nodejs is too old).
COPY --from=node-builder /usr/local/bin/node /usr/local/bin/node
COPY --from=node-builder /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && mkdir -p /ms-playwright \
 && npx --yes playwright@1.63.0 install chromium \
 && rm -rf /root/.npm /tmp/* \
 && chmod -R a+rX /ms-playwright

WORKDIR /app

RUN groupadd --gid 10001 bandori \
 && useradd --uid 10001 --gid bandori --create-home --shell /usr/sbin/nologin bandori \
 && mkdir -p /app/cache /app/output /app/config \
 && chown -R bandori:bandori /app

COPY --from=node-builder --chown=bandori:bandori /app/out-host ./out-host
COPY --from=node-builder --chown=bandori:bandori /app/dist ./dist
COPY --from=node-builder --chown=bandori:bandori /app/node_modules ./node_modules
COPY --from=node-builder --chown=bandori:bandori /app/package.json ./package.json
COPY --chown=bandori:bandori config.example.yaml ./
# Built-in 47 persona cards (ai.personaDir defaults to personas/bandori under /app).
COPY --chown=bandori:bandori personas ./personas
# Optional in-container RAG builder (imports ../../out-host/host/...).
COPY --chown=bandori:bandori scripts/assets/build-rag.mjs ./scripts/assets/build-rag.mjs
COPY --from=rust-builder /out/ /app/native-bin/

# Persistent state: asset cache + rendered outputs.
VOLUME ["/app/cache", "/app/output"]

EXPOSE 9882

USER bandori

STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${BANDORI_PORT}/api/v1/health" >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "out-host/host/main.js"]
