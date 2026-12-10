# ---- dependencies (native modules: sharp, better-sqlite3) ----
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
# x86-64: libvips from source for baseline CPUs (any x86-64, incl. VMs with a
# generic CPU type); arm64: no-op. See docker/build-libvips.sh.
COPY docker/build-libvips.sh docker/build-sharp.sh /usr/local/bin/
RUN build-libvips.sh && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && build-sharp.sh

# ---- country database for visitor analytics (DB-IP Lite, CC BY 4.0) ----
# Downloaded fresh on every build (the build date busts the cache); optional: a failed
# download only means no countries in Admin → Analytics.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS geo
ARG WEBPHOTO_BUILD_DATE=
COPY docker/fetch-geoip.mjs /fetch-geoip.mjs
RUN mkdir -p /geo && echo "build ${WEBPHOTO_BUILD_DATE}" && node /fetch-geoip.mjs /geo/dbip-country-lite.mmdb

# ---- runtime ----
FROM node:22-bookworm-slim
# cifs-utils: optional in-container SMB mount (see docker-compose.smb-direct.yml)
# tini: proper signal handling / zombie reaping
# ffmpeg: video posters, metadata and H.264 conversion; dcraw: full RAW decoding;
# libheif-examples: heif-convert, for HEIC photos the built-in decoder can't read
# plus, on x86-64, the runtime libraries of the libvips built above
COPY --from=deps /opt/vips /opt/vips
RUN apt-get update && apt-get install -y --no-install-recommends cifs-utils tini ffmpeg dcraw libheif-examples \
       $(cat /opt/vips/runtime-packages) \
    && rm -rf /var/lib/apt/lists/* \
    && if [ -d /opt/vips/lib ]; then echo /opt/vips/lib > /etc/ld.so.conf.d/vips.conf && ldconfig; fi \
    && rm -rf /opt/vips/include /opt/vips/lib/pkgconfig /opt/vips/lib/*.a

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    STORAGE_ROOT=/photos \
    CACHE_DIR=/cache \
    DATA_DIR=/data

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public
COPY docker/entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh \
    && mkdir -p /photos /cache /data \
    && chown -R node:node /photos /cache /data /app \
    && node -e "const s=require('sharp');console.log('sharp ready, libvips', s.versions.vips)"

EXPOSE 8080
VOLUME ["/cache", "/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"


# Country database (changes every build, so it comes late to keep the layers above cached).
COPY --from=geo /geo/ /usr/share/webphoto/

# Build identity, set by CI (last so it doesn't invalidate cached layers).
ARG WEBPHOTO_COMMIT=dev
ARG WEBPHOTO_BUILD_DATE=
ENV WEBPHOTO_COMMIT=$WEBPHOTO_COMMIT WEBPHOTO_BUILD_DATE=$WEBPHOTO_BUILD_DATE
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
CMD ["node", "server/index.js"]
