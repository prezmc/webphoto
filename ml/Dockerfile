# WebPhoto ML service — local CLIP embeddings for smart search (CPU, ONNX Runtime).

# ---- dependencies ----
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
# x86-64: libvips from source for baseline CPUs (any x86-64, incl. VMs with a
# generic CPU type); arm64: no-op. See build-libvips.sh.
COPY build-libvips.sh build-sharp.sh /usr/local/bin/
RUN build-libvips.sh && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# CPU only: skip onnxruntime-node's CUDA download on x64 (not needed, and it 404s).
RUN ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci --omit=dev --no-audit --no-fund && build-sharp.sh

# ---- runtime ----
FROM node:22-bookworm-slim
COPY --from=deps /opt/vips /opt/vips
RUN apt-get update && apt-get install -y --no-install-recommends $(cat /opt/vips/runtime-packages) \
    && rm -rf /var/lib/apt/lists/* \
    && if [ -d /opt/vips/lib ]; then echo /opt/vips/lib > /etc/ld.so.conf.d/vips.conf && ldconfig; fi \
    && rm -rf /opt/vips/include /opt/vips/lib/pkgconfig /opt/vips/lib/*.a

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json server.js faces.js ./

ENV NODE_ENV=production \
    PORT=3003 \
    MODEL_CACHE=/models \
    ML_MODEL=Xenova/clip-vit-base-patch16 \
    ML_DTYPE=fp32

# Optional: bake the model into the image so the container never needs
# internet access:  docker build --build-arg BAKE_MODEL=true -t webphoto-ml ml/
ARG BAKE_MODEL=false
RUN mkdir -p /models && if [ "$BAKE_MODEL" = "true" ]; then node server.js --download-only; fi \
    && chown -R node:node /models \
    && node -e "const s=require('sharp');console.log('sharp ready, libvips', s.versions.vips)"

USER node
EXPOSE 3003
VOLUME ["/models"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3003)+'/health').then(r=>r.json()).then(j=>process.exit(j.ready?0:1)).catch(()=>process.exit(1))"


# Build identity, set by CI (last so it doesn't invalidate cached layers).
ARG WEBPHOTO_COMMIT=dev
ARG WEBPHOTO_BUILD_DATE=
ENV WEBPHOTO_COMMIT=$WEBPHOTO_COMMIT WEBPHOTO_BUILD_DATE=$WEBPHOTO_BUILD_DATE
CMD ["node", "server.js"]
