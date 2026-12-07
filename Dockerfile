# ---- dependencies (native modules: sharp, better-sqlite3) ----
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    # WebAssembly build of sharp: fallback for CPUs without x86-64-v2 (see docker/sharp-cpu-fallback.cjs)
    && npm install --no-save --force --omit=dev --no-audit --no-fund \
       "@img/sharp-wasm32@$(node -p "require('sharp/package.json').version")"

# ---- runtime ----
FROM node:22-bookworm-slim
# cifs-utils: optional in-container SMB mount (see docker-compose.smb-direct.yml)
# tini: proper signal handling / zombie reaping
# ffmpeg: video posters, metadata and H.264 conversion; dcraw: full RAW decoding
RUN apt-get update && apt-get install -y --no-install-recommends cifs-utils tini ffmpeg dcraw \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_OPTIONS="--require /app/sharp-cpu-fallback.cjs" \
    NODE_ENV=production \
    PORT=8080 \
    STORAGE_ROOT=/photos \
    CACHE_DIR=/cache \
    DATA_DIR=/data

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public
COPY docker/entrypoint.sh /entrypoint.sh
COPY docker/sharp-cpu-fallback.cjs ./sharp-cpu-fallback.cjs

RUN chmod +x /entrypoint.sh \
    && mkdir -p /photos /cache /data \
    && chown -R node:node /photos /cache /data /app

EXPOSE 8080
VOLUME ["/cache", "/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
CMD ["node", "server/index.js"]
