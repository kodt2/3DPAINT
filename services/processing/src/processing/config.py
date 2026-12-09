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
    max_processing_bytes: int = Field(default=268435456, alias="MAX_PROCESSING_BYTES")
    max_polygons: int = Field(default=2_000_000, alias="MAX_POLYGONS")

    # --- operations -------------------------------------------------------
    health_port: int = Field(default=8080, alias="HEALTH_PORT")
    log_level: str = Field(default="INFO", alias="LOG_LEVEL")
    prefetch_count: int = Field(default=1, alias="PROCESSING_PREFETCH")

    @property
    def amqp_url(self) -> str:
        """The AMQP URL of the broker with the virtual host of ADR 0023."""
        from urllib.parse import quote

        user = quote(self.rabbitmq_user, safe="")
        password = quote(self.rabbitmq_password, safe="")
        return f"amqp://{user}:{password}@{self.rabbitmq_host}:{self.rabbitmq_port}/{self.rabbitmq_vhost}"
