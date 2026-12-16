"""Configuration of the processing worker.

Every value comes from the environment (AGENTS.md §5: no magic strings) and
is documented in ``infra/env/.env.example``. Names are deliberately the same
as in the Models service / the compose file (``RABBITMQ_*``, ``S3_*``).
"""

from __future__ import annotations

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Environment-driven settings of the worker."""

    model_config = SettingsConfigDict(env_file=None, extra="ignore")

    # --- broker (ADR 0023) ------------------------------------------------
    rabbitmq_host: str = Field(default="rabbitmq", alias="RABBITMQ_HOST")
    rabbitmq_port: int = Field(default=5672, alias="RABBITMQ_PORT")
    rabbitmq_user: str = Field(default="processing", alias="RABBITMQ_USER")
    rabbitmq_password: str = Field(default="", alias="RABBITMQ_PASSWORD")
    rabbitmq_vhost: str = Field(default="3dpaint", alias="RABBITMQ_VHOST")

    # The queue this worker owns (ADR 0023: ``<service>.inbox``).
    processing_queue: str = Field(default="processing.inbox", alias="PROCESSING_QUEUE")
    model_uploaded_exchange: str = Field(default="ModelUploaded", alias="MODEL_UPLOADED_EXCHANGE")
    model_processed_exchange: str = Field(
        default="ModelProcessed", alias="MODEL_PROCESSED_EXCHANGE"
    )
    model_processing_failed_exchange: str = Field(
        default="ModelProcessingFailed", alias="MODEL_PROCESSING_FAILED_EXCHANGE"
    )

    # --- object storage ---------------------------------------------------
    s3_endpoint: str = Field(default="http://storage:8333", alias="S3_ENDPOINT")
    s3_access_key: str = Field(default="", alias="S3_ACCESS_KEY")
    s3_secret_key: str = Field(default="", alias="S3_SECRET_KEY")
    s3_bucket: str = Field(default="user-data", alias="S3_BUCKET")
    s3_region: str = Field(default="", alias="S3_REGION")
    s3_use_ssl: bool = Field(default=False, alias="S3_USE_SSL")

    # --- processing limits (untrusted input, AGENTS.md §5) ----------------
    processing_fake: bool = Field(default=False, alias="PROCESSING_FAKE")
    processing_timeout_seconds: float = Field(default=300.0, alias="PROCESSING_TIMEOUT_SECONDS")
    processing_task_timeout_seconds: float = Field(
        default=120.0, alias="PROCESSING_TASK_TIMEOUT_SECONDS"
    )
    max_processing_bytes: int = Field(default=268435456, alias="MAX_PROCESSING_BYTES")
    max_json_bytes: int = Field(default=16_777_216, alias="MAX_GLTF_JSON_BYTES")
    max_vertices: int = Field(default=2_000_000, alias="MAX_VERTICES")
    max_polygons: int = Field(default=2_000_000, alias="MAX_POLYGONS")
    max_meshes: int = Field(default=1_000, alias="MAX_MESHES")
    max_materials: int = Field(default=1_000, alias="MAX_MATERIALS")
    max_textures: int = Field(default=256, alias="MAX_TEXTURES")
    max_texture_bytes: int = Field(default=33_554_432, alias="MAX_TEXTURE_BYTES")
    max_texture_dimension: int = Field(default=4096, alias="MAX_TEXTURE_DIMENSION")
    max_node_depth: int = Field(default=128, alias="MAX_NODE_DEPTH")
    parser_memory_limit_mb: int = Field(default=512, alias="PARSER_MEMORY_LIMIT_MB")
    chromium_executable_path: str = Field(default="", alias="CHROMIUM_EXECUTABLE_PATH")
    # Directory with the three.js/decoder assets (image: /app/three-assets,
    # generated from frontend/package-lock.json at build time; local runs use
    # the synced src/processing/assets/three — see scripts/sync-three-assets.mjs).
    three_assets_dir: str = Field(default="", alias="THREE_ASSETS_DIR")
    chromium_no_sandbox: bool = Field(default=True, alias="CHROMIUM_NO_SANDBOX")
    allow_compressed_glb: bool = Field(default=True, alias="ALLOW_COMPRESSED_GLB")
    # Step 6.5c-3: a version paints a bounded number of materials, and the UV
    # analysis is bounded in work (deterministic sampling, never random).
    max_paint_targets: int = Field(default=8, alias="MAX_PAINTED_MATERIALS")
    uv_tiled_threshold: float = Field(default=0.05, alias="UV_TILED_THRESHOLD")
    # Decision 2026-12-14 (measured: helmet 1.25, Mario 1.26, Spider-Man 10.7):
    # >2 = "symmetric paint possible", >5 = "strong overlap".
    uv_overlap_threshold: float = Field(default=2.0, alias="UV_OVERLAP_THRESHOLD")
    uv_overlap_strong_threshold: float = Field(default=5.0, alias="UV_OVERLAP_STRONG_THRESHOLD")
    # Step 6.5e (ADR 0010, поправка 6.5e): MODEL-wide triangle budget for the
    # overlap metric. Measured: sampling below ~full coverage biases the ratio
    # LOW (Spider-Man read 2.487 at 20k per primitive while the exact value is
    # 5.615), so the default sits above every model we have seen and the number
    # is exact; the cost is 7.2 s / 137 MB for a 195k-triangle model at 1024².
    uv_max_triangles: int = Field(default=300_000, alias="UV_ANALYSIS_MAX_TRIANGLES")
    # Temporary drawing unwrap (step 6.5d-4a, ADR 0027): a 195k-triangle model
    # measured 68 s and 327 MB, so the bake runs in its own sandboxed child with
    # a generous timeout and an address-space cap (the caller may pass a lower
    # triangle cap; this is the worker's own safety net).
    atlas_timeout_seconds: float = Field(default=180.0, alias="ATLAS_TIMEOUT_SECONDS")
    # 2 GB of ADDRESS SPACE, not of RSS: numpy/OpenBLAS reserve large mappings,
    # so 1 GB made xatlas fail with EAGAIN ("Resource temporarily unavailable")
    # in roughly half of the runs while the bake itself needed ~330 MB RSS.
    atlas_memory_limit_mb: int = Field(default=2048, alias="ATLAS_MEMORY_LIMIT_MB")
    atlas_max_triangles: int = Field(default=300_000, alias="ATLAS_MAX_TRIANGLES")
    # Exchanges the worker publishes to (ADR 0023: one topic exchange per event).
    atlas_ready_exchange: str = Field(default="AtlasReady", alias="ATLAS_READY_EXCHANGE")
    atlas_failed_exchange: str = Field(default="AtlasFailed", alias="ATLAS_FAILED_EXCHANGE")

    # --- operations -------------------------------------------------------
    health_port: int = Field(default=8080, alias="HEALTH_PORT")
    # Observability (step 6.3): one structured metrics line every N seconds.
    metrics_interval_seconds: float = Field(
        default=60.0, alias="PROCESSING_METRICS_INTERVAL_SECONDS"
    )
    # Safety valve: exit (and let the container restart) after N finished
    # tasks; 0 disables it. Guards against slow leaks in Chromium/three.js.
    max_tasks_per_process: int = Field(default=0, alias="PROCESSING_MAX_TASKS")
    log_level: str = Field(default="INFO", alias="LOG_LEVEL")
    prefetch_count: int = Field(default=1, alias="PROCESSING_PREFETCH")

    @property
    def amqp_url(self) -> str:
        """The AMQP URL of the broker with the virtual host of ADR 0023."""
        from urllib.parse import quote

        user = quote(self.rabbitmq_user, safe="")
        password = quote(self.rabbitmq_password, safe="")
        return f"amqp://{user}:{password}@{self.rabbitmq_host}:{self.rabbitmq_port}/{self.rabbitmq_vhost}"
