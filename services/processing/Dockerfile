# syntax=docker/dockerfile:1.7
# The processing worker image (step 6.2/6.3, ADR 0024): Python 3.12 + headless
# Chromium (SwiftShader WebGL) with the three.js/Draco/Meshopt assets the
# renderer needs.
#
# The assets come from the SAME npm package the SPA uses: the build stage reads
# `frontend/package-lock.json` and installs exactly that three version (network
# access happens ONLY at image build time — the running container never fetches
# anything, see ADR 0024). Nothing is vendored into git.
#
# Build context: the repository root (the frontend lockfile is needed).

FROM node:20.19.5-alpine3.22 AS three-assets
WORKDIR /src
COPY frontend/package.json frontend/package-lock.json ./
# --ignore-scripts: we only need the package files, no postinstall hooks.
RUN npm ci --ignore-scripts --no-audit --no-fund
RUN mkdir -p /three/build /three/examples/jsm/loaders /three/examples/jsm/utils \
      /three/examples/jsm/libs/draco/gltf \
 && cp node_modules/three/LICENSE /three/ \
 && cp node_modules/three/build/three.module.js node_modules/three/build/three.core.js /three/build/ \
 && cp node_modules/three/examples/jsm/loaders/GLTFLoader.js \
       node_modules/three/examples/jsm/loaders/DRACOLoader.js /three/examples/jsm/loaders/ \
 && cp node_modules/three/examples/jsm/utils/BufferGeometryUtils.js \
       node_modules/three/examples/jsm/utils/SkeletonUtils.js /three/examples/jsm/utils/ \
 && cp node_modules/three/examples/jsm/libs/meshopt_decoder.module.js /three/examples/jsm/libs/ \
 && cp node_modules/three/examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js \
       node_modules/three/examples/jsm/libs/draco/gltf/draco_decoder.wasm /three/examples/jsm/libs/draco/gltf/ \
 && node -p "JSON.parse(require('fs').readFileSync('node_modules/three/package.json','utf8')).version" > /three/VERSION

FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOME=/tmp \
    CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium \
    THREE_ASSETS_DIR=/app/three-assets

RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# The package metadata first: the dependency layer is cached independently of
# the source. `pip install .` (not uv) keeps the image lean — uv is a dev tool.
COPY services/processing/pyproject.toml ./
COPY services/processing/src ./src
# The runtime assets are NOT part of the package (gitignored, generated above).
RUN rm -rf src/processing/assets/three \
 && pip install . \
 && useradd --create-home --uid 10001 app \
 && chown -R app:app /app
COPY --from=three-assets /three /app/three-assets
RUN chown -R app:app /app/three-assets

USER app

EXPOSE 8080

ENTRYPOINT ["python", "-m", "processing"]
