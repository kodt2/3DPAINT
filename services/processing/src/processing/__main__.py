"""Entry point of the worker: ``python -m processing`` (container CMD)."""

from __future__ import annotations

import asyncio
import contextlib
import logging

import structlog

from .broker import run
from .config import Settings
from .health import start_health_server
from .metrics import METRICS


def main() -> None:
    settings = Settings()

    structlog.configure(
        processors=[
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso", utc=True),
            structlog.processors.StackInfoRenderer(),
            structlog.processors.format_exc_info,
            structlog.processors.JSONRenderer(),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(
            getattr(logging, settings.log_level.upper(), logging.INFO)
        ),
        cache_logger_on_first_use=True,
    )

    readiness: dict[str, object] = {}

    def probe() -> tuple[bool, dict[str, object]]:
        # Ready only when the worker can really work: consumer + S3 + assets.
        ready = bool(readiness) and bool(readiness.get("s3")) and bool(
            readiness.get("renderer_assets")
        )
        return ready, dict(readiness)

    def mark_ready(details: dict[str, object] | None = None) -> None:
        if details:
            readiness.update(details)

    start_health_server(settings.health_port, probe, METRICS.snapshot)
    structlog.get_logger(__name__).info(
        "processing_worker_starting",
        queue=settings.processing_queue,
        fake=settings.processing_fake,
        health_port=settings.health_port,
    )

    with contextlib.suppress(KeyboardInterrupt):  # pragma: no cover - container stop
        asyncio.run(run(settings, is_ready=mark_ready))


if __name__ == "__main__":
    main()
