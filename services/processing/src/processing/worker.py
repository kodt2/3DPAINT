"""Processing logic: one ``ModelUploaded`` message -> ModelProcessed / Failed.

The worker treats every input as untrusted (AGENTS.md §5):
- declared AND downloaded object sizes are checked against MAX_PROCESSING_BYTES;
- GLB structure/limits/URIs are parsed and validated in an isolated child
  process (RLIMIT_AS);
- WebGL preview rendering (WebP 512x512) runs in an isolated headless Chromium
  child process killed on timeout (PROCESSING_TASK_TIMEOUT_SECONDS);
- every failure maps to a stable ModelProcessingFailed code and acks the
  message, while invalid/poison payloads raise InvalidEventError -> DLQ.
"""

from __future__ import annotations

import asyncio
import shutil
import tempfile
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol

import structlog

from .config import Settings
from .events import (
    SCHEMA_VERSION,
    AtlasFailed,
    AtlasMetrics,
    AtlasReady,
    AtlasRequested,
    AtlasTarget,
    BoundingBox,
    ModelProcessed,
    ModelProcessingFailed,
    ModelUploaded,
    TextureUpdated,
    parse_atlas_requested_event,
    parse_texture_event,
    parse_uploaded_event,
)
from .fake import fake_process
from .glb import GlbLimits
from .metrics import METRICS
from .s3 import (
    S3Storage,
    atlas_glb_key,
    atlas_texture_key,
    preview_key,
    preview_version_key,
    processed_glb_key,
    processed_version_glb_key,
)
from .sandbox import find_chromium_binary, run_atlas_task, run_sandboxed_task
from .texture import MaterialPaint, RebuildError, rebuild_with_texture
from .uvanalysis import analyse_glb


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
        raw = self._message_kind(body)
        if raw == "TextureUpdated":
            await self._handle_texture(body)
            return
        if raw == "AtlasRequested":
            await self._handle_atlas(body)
            return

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
                event, "internal", "Внутренняя ошибка обработки. Попробуйте ещё раз."
            )

    @staticmethod
    def _message_kind(body: bytes) -> str:
        """Which contract event this message is (by its own field names).

        The queue carries two event kinds (ModelUploaded, TextureUpdated); the
        broker layer already validated MT-MessageType, so a simple marker check
        is enough — and it keeps the Python side free of a header dependency.
        """
        import json as _json

        try:
            payload = _json.loads(body)
        except ValueError:
            return "invalid"
        # Step 6.5c-3: a version paints a LIST of materials, so the marker is
        # `targets`. (Keeping `textureKey` here silently routed every
        # multi-material event into the ModelUploaded validator, which dead-
        # lettered it and left the model in Processing forever — found by the
        # first multi-material e2e run.)
        if isinstance(payload, dict) and ("targets" in payload or "textureKey" in payload):
            return "TextureUpdated"
        # Step 6.5d-4a (ADR 0027): the unwrap request. `sourceGlbKey` is shared
        # with TextureUpdated on purpose (both rebuild from the original), so the
        # marker must be `atlasVersion`.
        if isinstance(payload, dict) and "atlasVersion" in payload:
            return "AtlasRequested"
        return "ModelUploaded"

    async def _handle_texture(self, body: bytes) -> None:
        """Rebuild the GLB with the painted texture and refresh the preview.

        The same rules as the model pipeline apply (ADR 0024): untrusted input,
        a streaming download limit, an isolated render, and an *Failed event
        instead of a silent retry loop. The result overwrites the processed
        object (the version lives in S3 under textures/v{N}, so the rebuilt GLB
        is a projection of the current paint — ADR 0010 §10).
        """
        texture = parse_texture_event(body)
        total_start = time.perf_counter()
        workdir = Path(tempfile.mkdtemp(prefix="3dpaint-paint-"))

        try:
            if len(texture.targets) > self._settings.max_paint_targets:
                raise ProcessingError(
                    "texture_invalid",
                    "За версию можно покрасить не больше "
                    f"{self._settings.max_paint_targets} материалов.",
                )

            paints: list[MaterialPaint] = []
            total_bytes = 0
            for target in texture.targets:
                texture_path = workdir / f"paint-m{target.material_index}.png"
                try:
                    await asyncio.wait_for(
                        asyncio.to_thread(
                            self._download_with_limit,
                            target.texture_key,
                            texture_path,
                        ),
                        timeout=self._settings.processing_timeout_seconds,
                    )
                except ValueError as exc:
                    raise ProcessingError(
                        "texture_invalid",
                        f"Текстура превышает лимит ({self._settings.max_processing_bytes} Б).",
                    ) from exc
                total_bytes += texture_path.stat().st_size
                if total_bytes > self._settings.max_texture_bytes:
                    raise ProcessingError(
                        "texture_invalid",
                        "Суммарный размер текстур версии больше лимита.",
                    )
                paints.append(
                    MaterialPaint(material_index=target.material_index, png_path=texture_path)
                )

            source_key = texture.source_glb_key
            if not source_key:
                raise ProcessingError(
                    "texture_target_missing",
                    "В событии нет исходного GLB для пересборки.",
                )

            source = workdir / "source.glb"
            await asyncio.wait_for(
                asyncio.to_thread(
                    self._download_with_limit, source_key, source
                ),
                timeout=self._settings.processing_timeout_seconds,
            )

            rebuilt = workdir / "rebuilt.glb"
            try:
                result = await asyncio.to_thread(
                    rebuild_with_texture,
                    source,
                    paints,
                    rebuilt,
                    image_name=f"paint-v{texture.version}",
                    max_texture_bytes=self._settings.max_texture_bytes,
                    max_textures=self._settings.max_textures,
                )
            except RebuildError as exc:
                raise ProcessingError(exc.code, exc.message) from exc

            owner_id = str(texture.owner_id)
            model_id = str(texture.model_id)
            glb_key = processed_glb_key(owner_id, model_id)

            limits = GlbLimits(
                max_file_bytes=self._settings.max_processing_bytes,
                max_json_bytes=self._settings.max_json_bytes,
                max_vertices=self._settings.max_vertices,
                max_triangles=self._settings.max_polygons,
                max_meshes=self._settings.max_meshes,
                max_materials=self._settings.max_materials,
                max_textures=self._settings.max_textures,
                max_texture_bytes=self._settings.max_texture_bytes,
                max_texture_dimension=self._settings.max_texture_dimension,
                max_node_depth=self._settings.max_node_depth,
                allow_compressed=self._settings.allow_compressed_glb,
            )
            chromium = find_chromium_binary(self._settings.chromium_executable_path)
            task_timeout = min(
                self._settings.processing_timeout_seconds,
                self._settings.processing_task_timeout_seconds,
            )
            sandbox_res = await asyncio.wait_for(
                asyncio.to_thread(
                    run_sandboxed_task,
                    rebuilt,
                    workdir,
                    limits=limits,
                    timeout_seconds=task_timeout,
                    chromium_path=chromium,
                    chromium_no_sandbox=self._settings.chromium_no_sandbox,
                    parser_memory_limit_mb=self._settings.parser_memory_limit_mb,
                ),
                timeout=self._settings.processing_timeout_seconds,
            )

            preview = preview_key(owner_id, model_id, ext="webp")
            # Step 6.5c-1: the version keeps its own immutable artifacts, so the
            # viewer can show "Version N" after later saves (ADR 0010 §10). The
            # current keys stay the ones the model/list point at.
            version_glb_key = processed_version_glb_key(owner_id, model_id, texture.version)
            version_preview_key = preview_version_key(owner_id, model_id, texture.version)
            await asyncio.to_thread(
                self._storage.upload_file, result.glb_path, glb_key, "model/gltf-binary"
            )
            await asyncio.to_thread(
                self._storage.upload_file, result.glb_path, version_glb_key, "model/gltf-binary"
            )
            await asyncio.to_thread(
                self._storage.upload_file, sandbox_res.preview_webp_path, preview, "image/webp"
            )
            await asyncio.to_thread(
                self._storage.upload_file,
                sandbox_res.preview_webp_path,
                version_preview_key,
                "image/webp",
            )

            processed = ModelProcessed(
                event_id=uuid.uuid4(),
                correlation_id=texture.correlation_id,
                occurred_at=datetime.now(UTC),
                schema_version=SCHEMA_VERSION,
                model_id=texture.model_id,
                glb_key=glb_key,
                preview_key=preview,
                vertex_count=sandbox_res.vertex_count,
                face_count=sandbox_res.face_count,
                bounding_box=sandbox_res.bounding_box,
                has_uv=sandbox_res.has_uv,
                version=texture.version,
                version_glb_key=version_glb_key,
                version_preview_key=version_preview_key,
            )
            await self._publisher.publish(
                self._settings.model_processed_exchange, processed.to_json()
            )

            total_ms = (time.perf_counter() - total_start) * 1000.0
            METRICS.record_processed(total_ms)
            self._log.info(
                "texture_applied",
                correlation_id=str(texture.correlation_id),
                model_id=model_id,
                version=texture.version,
                materials=result.material_count,
                split_images=result.split_images,
                created_textures=result.created_textures,
                glb_key=glb_key,
                preview_key=preview,
                total_ms=round(total_ms, 1),
                result="processed",
            )
        except ProcessingError as exc:
            await self._publish_texture_failed(texture, exc.code, exc.message)
        except TimeoutError:
            await self._publish_texture_failed(
                texture, "timeout", "Пересборка превысила лимит времени."
            )
        except Exception:
            self._log.exception("texture_rebuild_failed", model_id=str(texture.model_id))
            await self._publish_texture_failed(
                texture,
                "texture_rebuild_failed",
                "Не удалось пересобрать модель. Попробуйте ещё раз.",
            )
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    async def _handle_atlas(self, body: bytes) -> None:
        """Build the temporary drawing unwrap and bake the baseColor atlases.

        Step 6.5d-4a (ADR 0027). The unwrap is built from the model's ORIGINAL
        upload (never from a processed/painted result), stored under its own
        keys, and reported with ``AtlasReady``/``AtlasFailed``. A failure here
        never touches the model itself: it only marks the atlas Failed, so a
        Ready model stays usable on its own UVs.
        """
        event = parse_atlas_requested_event(body)
        workdir = Path(tempfile.mkdtemp(prefix="3dpaint-atlas-"))
        started = time.perf_counter()

        try:
            source = workdir / "source.glb"
            try:
                await asyncio.wait_for(
                    asyncio.to_thread(self._download_with_limit, event.source_glb_key, source),
                    timeout=self._settings.processing_timeout_seconds,
                )
            except ValueError as exc:
                raise ProcessingError(
                    "atlas_too_large",
                    f"Файл модели превышает лимит ({self._settings.max_processing_bytes} Б).",
                ) from exc

            max_atlas_size = event.max_atlas_size or 2048
            max_triangles = min(
                event.max_triangles or self._settings.atlas_max_triangles,
                self._settings.atlas_max_triangles,
            )
            timeout = min(
                self._settings.atlas_timeout_seconds,
                self._settings.processing_task_timeout_seconds,
            )
            result = await asyncio.wait_for(
                asyncio.to_thread(
                    run_atlas_task,
                    source,
                    workdir,
                    atlas_version=event.atlas_version,
                    max_atlas_size=max_atlas_size,
                    max_triangles=max_triangles,
                    timeout_seconds=timeout,
                    memory_limit_mb=self._settings.atlas_memory_limit_mb,
                ),
                timeout=self._settings.atlas_timeout_seconds,
            )

            owner_id = str(event.owner_id)
            model_id = str(event.model_id)
            glb_key = atlas_glb_key(owner_id, model_id)
            await asyncio.to_thread(
                self._storage.upload_file, result.glb_path, glb_key, "model/gltf-binary"
            )

            targets: list[AtlasTarget] = []
            for target in result.targets:
                material_index = int(target["materialIndex"])
                png_path = Path(str(target["path"]))
                key = atlas_texture_key(owner_id, model_id, material_index)
                await asyncio.to_thread(self._storage.upload_file, png_path, key, "image/png")
                size_bytes = await asyncio.to_thread(lambda path=png_path: path.stat().st_size)
                targets.append(
                    AtlasTarget(
                        material_index=material_index,
                        texture_key=key,
                        width=int(target["width"]),
                        height=int(target["height"]),
                        size_bytes=size_bytes,
                    )
                )

            ready = AtlasReady(
                event_id=uuid.uuid4(),
                correlation_id=event.correlation_id,
                occurred_at=datetime.now(UTC),
                schema_version=SCHEMA_VERSION,
                model_id=event.model_id,
                owner_id=event.owner_id,
                atlas_version=event.atlas_version,
                glb_key=glb_key,
                targets=targets,
                metrics=AtlasMetrics(
                    chart_count=max(1, result.charts),
                    fill_ratio=min(1.0, max(0.0, result.fill)),
                    triangle_count=max(1, result.triangles),
                    bake_ms=result.bake_ms,
                    total_ms=result.total_ms,
                ),
            )
            await self._publisher.publish(
                self._settings.atlas_ready_exchange, ready.to_json()
            )

            total_ms = (time.perf_counter() - started) * 1000.0
            self._log.info(
                "atlas_ready",
                correlation_id=str(event.correlation_id),
                model_id=model_id,
                atlas_version=event.atlas_version,
                materials=len(targets),
                charts=result.charts,
                triangles=result.triangles,
                total_ms=round(total_ms, 1),
                result="ready",
            )
        except ProcessingError as exc:
            await self._publish_atlas_failed(event, exc.code, exc.message)
        except TimeoutError:
            await self._publish_atlas_failed(
                event, "atlas_timeout", "Построение развёртки превысило лимит времени."
            )
        except Exception:
            self._log.exception("atlas_failed_unexpectedly", model_id=str(event.model_id))
            await self._publish_atlas_failed(
                event,
                "atlas_failed",
                "Не удалось построить временную развёртку. Попробуйте ещё раз.",
            )
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    async def _publish_atlas_failed(
        self, event: AtlasRequested, code: str, reason: str
    ) -> None:
        failed = AtlasFailed(
            event_id=uuid.uuid4(),
            correlation_id=event.correlation_id,
            occurred_at=datetime.now(UTC),
            schema_version=SCHEMA_VERSION,
            model_id=event.model_id,
            owner_id=event.owner_id,
            atlas_version=event.atlas_version,
            code=code,
            reason=reason,
        )
        await self._publisher.publish(self._settings.atlas_failed_exchange, failed.to_json())
        self._log.warning(
            "atlas_failed",
            correlation_id=str(event.correlation_id),
            model_id=str(event.model_id),
            atlas_version=event.atlas_version,
            code=code,
        )

    async def _publish_texture_failed(self, event: TextureUpdated, code: str, reason: str) -> None:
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
        METRICS.record_failed(code)
        self._log.warning(
            "texture_rebuild_failed",
            correlation_id=str(event.correlation_id),
            model_id=str(event.model_id),
            code=code,
            reason=reason,
            result="failed",
        )

    async def _process(self, event: ModelUploaded) -> None:
        t_start = time.perf_counter()
        if event.size_bytes > self._settings.max_processing_bytes:
            raise ProcessingError(
                "limits_exceeded",
                f"Файл больше лимита обработки ({self._settings.max_processing_bytes} байт).",
            )

        workdir = Path(tempfile.mkdtemp(prefix="3dpaint-processing-"))
        try:
            t_dl = time.perf_counter()
            original = workdir / "original.glb"
            try:
                actual_bytes = await asyncio.wait_for(
                    asyncio.to_thread(
                        self._download_with_limit,
                        event.object_key,
                        original,
                    ),
                    timeout=self._settings.processing_timeout_seconds,
                )
            except ValueError as exc:
                raise ProcessingError(
                    "limits_exceeded",
                    f"Скачанный объект превышает лимит ({self._settings.max_processing_bytes} Б).",
                ) from exc
            download_ms = (time.perf_counter() - t_dl) * 1000.0
            if actual_bytes is None:
                actual_bytes = original.stat().st_size

            owner_id = str(event.owner_id)
            model_id = str(event.model_id)
            glb_key = processed_glb_key(owner_id, model_id)

            # Step 6.5c-3a: quiet UV-only re-analysis. Downloads the original,
            # computes UV metrics/levels and publishes ModelProcessed with
            # reprocess="analysis". NEVER writes to S3 (processed/model.glb,
            # processed/v{N}/* and previews stay untouched) and NEVER changes
            # model status in Models.
            if event.reprocess == "analysis":
                try:
                    uv = await asyncio.to_thread(
                        analyse_glb,
                        original,
                        tiled_threshold=self._settings.uv_tiled_threshold,
                        overlap_threshold=self._settings.uv_overlap_threshold,
                        strong_overlap_threshold=self._settings.uv_overlap_strong_threshold,
                        max_triangles=self._settings.uv_max_triangles,
                    )
                except Exception:  # analysis never fails a model
                    uv = None

                processed = ModelProcessed(
                    event_id=uuid.uuid4(),
                    correlation_id=event.correlation_id,
                    occurred_at=datetime.now(UTC),
                    schema_version=SCHEMA_VERSION,
                    model_id=event.model_id,
                    glb_key=glb_key,
                    preview_key=preview_key(owner_id, model_id, ext="webp"),
                    vertex_count=uv.vertex_count if uv else 0,
                    face_count=uv.triangle_count if uv else 0,
                    bounding_box=BoundingBox(min=[0.0, 0.0, 0.0], max=[0.0, 0.0, 0.0]),
                    has_uv=bool(uv and uv.vertex_count > 0) if uv else None,
                    uv_out_of_range=uv.out_of_range if uv else None,
                    uv_overlap_ratio=uv.overlap_ratio if uv else None,
                    uv_tiled=uv.tiled if uv else None,
                    uv_overlap=uv.overlap if uv else None,
                    uv_overlap_level=uv.level if uv else None,
                    reprocess="analysis",
                )
                await self._publisher.publish(
                    self._settings.model_processed_exchange, processed.to_json()
                )
                total_ms = (time.perf_counter() - t_start) * 1000.0
                self._log.info(
                    "model_uv_reanalyzed",
                    correlation_id=str(event.correlation_id),
                    model_id=model_id,
                    uv_out_of_range=uv.out_of_range if uv else None,
                    uv_overlap_ratio=uv.overlap_ratio if uv else None,
                    uv_tiled=uv.tiled if uv else None,
                    uv_overlap=uv.overlap if uv else None,
                    uv_overlap_level=uv.level if uv else None,
                    download_ms=round(download_ms, 1),
                    total_ms=round(total_ms, 1),
                    result="analysis",
                )
                return

            if self._settings.processing_fake:
                result = await asyncio.wait_for(
                    asyncio.to_thread(fake_process, original, workdir / "out", event.content_type),
                    timeout=self._settings.processing_timeout_seconds,
                )
                if result.face_count > self._settings.max_polygons:
                    raise ProcessingError(
                        "limits_exceeded",
                        f"Превышен лимит полигонов ({self._settings.max_polygons}).",
                    )
                preview = preview_key(owner_id, model_id, ext="png")
                await asyncio.to_thread(
                    self._storage.upload_file, result.glb_path, glb_key, "model/gltf-binary"
                )
                await asyncio.to_thread(
                    self._storage.upload_bytes, preview, result.preview_png, "image/png"
                )
                vertex_count = result.vertex_count
                face_count = result.face_count
                bounding_box = result.bounding_box
                has_uv: bool | None = None
                parse_ms = 0.0
                render_ms = 0.0
                upload_ms = 0.0
            else:
                limits = GlbLimits(
                    max_file_bytes=self._settings.max_processing_bytes,
                    max_json_bytes=self._settings.max_json_bytes,
                    max_vertices=self._settings.max_vertices,
                    max_triangles=self._settings.max_polygons,
                    max_meshes=self._settings.max_meshes,
                    max_materials=self._settings.max_materials,
                    max_textures=self._settings.max_textures,
                    max_texture_bytes=self._settings.max_texture_bytes,
                    max_texture_dimension=self._settings.max_texture_dimension,
                    max_node_depth=self._settings.max_node_depth,
                    allow_compressed=self._settings.allow_compressed_glb,
                )
                chromium = find_chromium_binary(self._settings.chromium_executable_path)
                task_timeout = min(
                    self._settings.processing_timeout_seconds,
                    self._settings.processing_task_timeout_seconds,
                )
                sandbox_res = await asyncio.wait_for(
                    asyncio.to_thread(
                        run_sandboxed_task,
                        original,
                        workdir,
                        limits=limits,
                        timeout_seconds=task_timeout,
                        chromium_path=chromium,
                        chromium_no_sandbox=self._settings.chromium_no_sandbox,
                        parser_memory_limit_mb=self._settings.parser_memory_limit_mb,
                    ),
                    timeout=self._settings.processing_timeout_seconds,
                )

                t_up = time.perf_counter()
                preview = preview_key(owner_id, model_id, ext="webp")
                await asyncio.to_thread(
                    self._storage.upload_file, sandbox_res.glb_path, glb_key, "model/gltf-binary"
                )
                await asyncio.to_thread(
                    self._storage.upload_file,
                    sandbox_res.preview_webp_path,
                    preview,
                    "image/webp",
                )
                upload_ms = (time.perf_counter() - t_up) * 1000.0
                vertex_count = sandbox_res.vertex_count
                face_count = sandbox_res.face_count
                bounding_box = sandbox_res.bounding_box
                has_uv = sandbox_res.has_uv
                parse_ms = sandbox_res.parse_ms
                render_ms = sandbox_res.render_ms

            # Step 6.5c-3: UV analysis of the source model (tiling/overlap are
            # properties of the model, the UI warns about them). Best effort:
            # an unreadable-but-accepted file must not fail the pipeline.
            try:
                uv = await asyncio.to_thread(
                    analyse_glb,
                    original,
                    tiled_threshold=self._settings.uv_tiled_threshold,
                    overlap_threshold=self._settings.uv_overlap_threshold,
                    strong_overlap_threshold=self._settings.uv_overlap_strong_threshold,
                    max_triangles=self._settings.uv_max_triangles,
                )
            except Exception:  # analysis never fails a model
                uv = None

            processed = ModelProcessed(
                event_id=uuid.uuid4(),
                correlation_id=event.correlation_id,
                occurred_at=datetime.now(UTC),
                schema_version=SCHEMA_VERSION,
                model_id=event.model_id,
                glb_key=glb_key,
                preview_key=preview,
                vertex_count=vertex_count,
                face_count=face_count,
                bounding_box=bounding_box,
                has_uv=has_uv,
                uv_out_of_range=uv.out_of_range if uv else None,
                uv_overlap_ratio=uv.overlap_ratio if uv else None,
                uv_tiled=uv.tiled if uv else None,
                uv_overlap=uv.overlap if uv else None,
                uv_overlap_level=uv.level if uv else None,
                reprocess=event.reprocess,
            )
            await self._publisher.publish(
                self._settings.model_processed_exchange, processed.to_json()
            )

            total_ms = (time.perf_counter() - t_start) * 1000.0
            METRICS.record_processed(total_ms)
            self._log.info(
                "model_processed",
                correlation_id=str(event.correlation_id),
                model_id=model_id,
                input_bytes=actual_bytes,
                glb_key=glb_key,
                preview_key=preview,
                vertex_count=vertex_count,
                face_count=face_count,
                has_uv=has_uv,
                download_ms=round(download_ms, 1),
                parse_ms=round(parse_ms, 1),
                render_ms=round(render_ms, 1),
                upload_ms=round(upload_ms, 1),
                total_ms=round(total_ms, 1),
                result="processed",
            )
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    def _download_with_limit(self, key: str, dest: Path) -> int:
        try:
            size = self._storage.download_to_file(
                key, dest, max_bytes=self._settings.max_processing_bytes
            )
        except TypeError:
            # Backward-compat for test fakes that implement (key, dest).
            size = self._storage.download_to_file(key, dest)
        return int(size) if size is not None else dest.stat().st_size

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
        METRICS.record_failed(code)
        self._log.warning(
            "model_processing_failed",
            correlation_id=str(event.correlation_id),
            model_id=str(event.model_id),
            code=code,
            reason=reason,
            result="failed",
        )
