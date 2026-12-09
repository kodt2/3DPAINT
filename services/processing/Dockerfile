# The processing worker image (step 6.2, ADR 0024): Python 3.12 + headless
# Chromium (SwiftShader WebGL) + bundled Three.js/Draco/Meshopt assets.
# Non-root user (`app`), designed to run with a read-only root filesystem,
# tmpfs for /tmp and /dev/shm, no published ports.
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOME=/tmp \
    CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium

# Pin Debian snapshot/package installation cleanly without extra recommends.
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install the package and its runtime dependencies (including websockets).
COPY pyproject.toml ./
COPY src ./src
RUN pip install .

# Dedicated unprivileged user: the worker processes untrusted user GLBs.
RUN useradd --create-home --uid 10001 app \
    && chown -R app:app /app
USER app

EXPOSE 8080

ENTRYPOINT ["python", "-m", "processing"]
