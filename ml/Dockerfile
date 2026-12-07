# WebPhoto ML service — local CLIP embeddings for smart search (CPU, ONNX Runtime).
FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
# CPU only: skip onnxruntime-node's CUDA download on x64 (not needed, and it 404s).
RUN ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci --omit=dev --no-audit --no-fund \
    # WebAssembly build of sharp: fallback for CPUs without x86-64-v2 (see sharp-cpu-fallback.cjs)
    && ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install --no-save --force --omit=dev --no-audit --no-fund \
       "@img/sharp-wasm32@$(node -p "require('sharp/package.json').version")"

COPY server.js faces.js sharp-cpu-fallback.cjs ./

ENV NODE_OPTIONS="--require /app/sharp-cpu-fallback.cjs" \
    NODE_ENV=production \
    PORT=3003 \
    MODEL_CACHE=/models \
    ML_MODEL=Xenova/clip-vit-base-patch16 \
    ML_DTYPE=fp32

# Optional: bake the model into the image so the container never needs
# internet access:  docker build --build-arg BAKE_MODEL=true -t webphoto-ml ml/
ARG BAKE_MODEL=false
RUN mkdir -p /models && if [ "$BAKE_MODEL" = "true" ]; then node server.js --download-only; fi \
    && chown -R node:node /models

USER node
EXPOSE 3003
VOLUME ["/models"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3003)+'/health').then(r=>r.json()).then(j=>process.exit(j.ready?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
