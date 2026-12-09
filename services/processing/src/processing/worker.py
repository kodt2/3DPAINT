"""Processing logic: one ``ModelUploaded`` message -> ModelProcessed / Failed.

The worker treats every input as untrusted (AGENTS.md §5): the declared size
is checked against the limit BEFORE anything is downloaded, the whole
processing runs under a hard timeout, and every failure turns into a
``ModelProcessingFailed`` event with a stable code instead of an exception
that would requeue the message forever.
"""

from __future__ import annotations

import asyncio
import shutil
import tempfile
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol

import structlog

from .config import Settings
from .events import (
    SCHEMA_VERSION,
    ModelProcessed,
    ModelProcessingFailed,
    ModelUploaded,
    parse_uploaded_event,
)
from .fake import fake_process
from .s3 import S3Storage, preview_key, processed_glb_key


class EventPublisher(Protocol):
    """Sends an event to a named exchange (implemented by the broker layer)."""

    async def publish(self, exchange: str, body: str) -> None: ...


class ProcessingError(Exception):
    """A processing failure with a stable, machine-readable code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class ProcessingWorker:
    """Turns one uploaded file into the processed artifacts + an event."""

    def __init__(
        self,
        settings: Settings,
        storage: S3Storage,
        publisher: EventPublisher,
        logger: structlog.stdlib.BoundLogger | None = None,
    ) -> None:
        self._settings = settings
        self._storage = storage
        self._publisher = publisher
        self._log = logger or structlog.get_logger(__name__)

    async def handle(self, body: bytes) -> None:
        """Handle one raw message.

        Raises:
            InvalidEventError: the message is not a valid event; the broker
                layer must reject it into the dead-letter queue without a
                retry (never requeue a message that can never succeed).
        """
        event = parse_uploaded_event(body)

        try:
            await self._process(event)
        except ProcessingError as exc:
            await self._publish_failed(event, exc.code, exc.message)
        except TimeoutError:
            await self._publish_failed(event, "timeout", "Обработка превысила лимит времени.")
        except Exception:
            # Never let an unexpected error requeue the message forever: the
            # user sees a Failed model with a retry option instead.
            self._log.exception("processing_failed_unexpectedly", model_id=str(event.model_id))
            await self._publish_failed(
                event, "processing_error", "Внутренняя ошибка обработки. Попробуйте ещё раз."
            )

    async def _process(self, event: ModelUploaded) -> None:
        if event.size_bytes > self._settings.max_processing_bytes:
            raise ProcessingError(
                "file_too_large",
                f"Файл больше лимита обработки ({self._settings.max_processing_bytes} байт).",
            )

        if not self._settings.processing_fake:
            # 6.2 replaces this branch with the real renderer; until then the
            # honest answer is a clear failure, not a silent 6.1 placeholder.
            raise ProcessingError(
                "renderer_unavailable",
                "Реальный рендер появится в шаге 6.2 (PROCESSING_FAKE=false).",
            )

        workdir = Path(tempfile.mkdtemp(prefix="3dpaint-processing-"))
        try:
            original = workdir / "original.bin"
            await asyncio.to_thread(self._storage.download_to_file, event.object_key, original)

            result = await asyncio.wait_for(
                asyncio.to_thread(fake_process, original, workdir / "out", event.content_type),
                timeout=self._settings.processing_timeout_seconds,
            )

            if result.face_count > self._settings.max_polygons:
                raise ProcessingError(
                    "limit_exceeded",
                    f"Модель содержит больше полигонов, чем разрешено "
                    f"({self._settings.max_polygons}).",
                )

            owner_id = str(event.owner_id)
            model_id = str(event.model_id)
            glb_key = processed_glb_key(owner_id, model_id)
            preview = preview_key(owner_id, model_id)

            await asyncio.to_thread(
                self._storage.upload_file, result.glb_path, glb_key, "model/gltf-binary"
            )
            await asyncio.to_thread(
                self._storage.upload_bytes, preview, result.preview_png, "image/png"
            )

            processed = ModelProcessed(
                event_id=uuid.uuid4(),
                correlation_id=event.correlation_id,
                occurred_at=datetime.now(UTC),
                schema_version=SCHEMA_VERSION,
                model_id=event.model_id,
                glb_key=glb_key,
                preview_key=preview,
                vertex_count=result.vertex_count,
                face_count=result.face_count,
                bounding_box=result.bounding_box,
            )
            await self._publisher.publish(
                self._settings.model_processed_exchange, processed.to_json()
            )

            self._log.info(
                "model_processed",
                model_id=model_id,
                glb_key=glb_key,
                preview_key=preview,
                vertex_count=result.vertex_count,
                face_count=result.face_count,
            )
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    async def _publish_failed(self, event: ModelUploaded, code: str, reason: str) -> None:
        failed = ModelProcessingFailed(
            event_id=uuid.uuid4(),
            correlation_id=event.correlation_id,
            occurred_at=datetime.now(UTC),
            schema_version=SCHEMA_VERSION,
            model_id=event.model_id,
            code=code,
            reason=reason,
        )
        await self._publisher.publish(
            self._settings.model_processing_failed_exchange, failed.to_json()
        )
        self._log.warning(
            "model_processing_failed", model_id=str(event.model_id), code=code, reason=reason
        )
