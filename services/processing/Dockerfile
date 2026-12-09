# The processing worker image (step 6.1). Python 3.12, non-root, no published
# ports (the compose service maps only what it needs; AGENTS.md §5).
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

# The package metadata first: the dependency layer is cached independently of
# the source. `pip install .` (not uv) keeps the image lean — uv is a dev tool.
COPY pyproject.toml ./
COPY src ./src
RUN pip install .

# A dedicated unprivileged user: the worker reads untrusted files.
RUN useradd --create-home --uid 10001 app \
    && chown -R app:app /app
USER app

EXPOSE 8080

ENTRYPOINT ["python", "-m", "processing"]
