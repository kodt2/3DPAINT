"""Event contracts of the processing worker (contracts/events/*.schema.json).

The pydantic models mirror the JSON Schemas (field names via camelCase
aliases). The schemas are strict for PRODUCERS (`additionalProperties:
false`); the consumer here tolerates unknown fields while still validating
everything it knows (ADR 0023 amendment 6.1).
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError

#: Version of the events this worker understands (ARCHITECTURE.md §7.1).
SCHEMA_VERSION: int = 1

# MassTransit resolves the .NET type of a RAW JSON message from the
# MT-MessageType header, so this namespace must equal the CLR namespace of the
# C# records (contracts/dotnet/Events). It is declared in
# contracts/events/message-types.json and pinned by tests on both sides:
# services/models/tests/ContractSchemaConformanceTests.cs (C# namespace) and
# tests/test_schemas.py (what this publisher actually sends).
MESSAGE_TYPE_NAMESPACE: str = "ThreePaint.Contracts.Events"


def message_type(event_name: str) -> str:
    """The MT-MessageType header value MassTransit expects for an event."""
    return f"urn:message:{MESSAGE_TYPE_NAMESPACE}:{event_name}"


#: Event name -> schema file name (the single source of truth is contracts/).
EVENT_SCHEMAS: dict[str, str] = {
    "ModelUploaded": "model-uploaded.schema.json",
    "ModelProcessed": "model-processed.schema.json",
    "ModelProcessingFailed": "model-processing-failed.schema.json",
    "TextureUpdated": "texture-updated.schema.json",
    # Step 6.5d-4a: the temporary drawing unwrap (ADR 0027). AtlasRequested is
    # consumed here; AtlasReady/AtlasFailed are produced here (the same models
    # are used by the conformance test in both directions).
    "AtlasRequested": "atlas-requested.schema.json",
    "AtlasReady": "atlas-ready.schema.json",
    "AtlasFailed": "atlas-failed.schema.json",
}


class InvalidEventError(Exception):
    """The message is not a usable event: broken JSON, a missing/mistyped
    field or an unsupported schemaVersion. Such a message goes straight to the
    dead-letter queue — never into a retry loop (ADR 0023).
    """


class EventBase(BaseModel):
    """The four fields every event carries (ARCHITECTURE.md §7.1)."""

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    event_id: uuid.UUID = Field(alias="eventId")
    correlation_id: uuid.UUID = Field(alias="correlationId")
    occurred_at: datetime = Field(alias="occurredAt")
    # Required by the contract (the schemas list it in `required`); the
    # producers build it from SCHEMA_VERSION explicitly.
    schema_version: int = Field(alias="schemaVersion", ge=1)

    def to_json(self) -> str:
        """The wire form: camelCase, no nulls (the exact schema names)."""
        return self.model_dump_json(by_alias=True, exclude_none=True)


class ModelUploaded(EventBase):
    """``ModelUploaded``: the original file is in storage and needs processing."""

    model_id: uuid.UUID = Field(alias="modelId")
    owner_id: uuid.UUID = Field(alias="ownerId")
    object_key: str = Field(alias="objectKey", min_length=1)
    original_file_name: str = Field(alias="originalFileName", min_length=1)
    size_bytes: int = Field(alias="sizeBytes", ge=0)
    content_type: str = Field(alias="contentType", min_length=1)
    # Step 6.5c-3a: "analysis" runs UV analysis only (no S3 writes, no
    # preview rebuild, no status change); "full" or None = normal processing.
    reprocess: str | None = Field(default=None, alias="reprocess")


class BoundingBox(BaseModel):
    model_config = ConfigDict(extra="ignore")

    min: list[float]
    max: list[float]


class ModelProcessed(EventBase):
    """``ModelProcessed``: the processed GLB and the preview are in storage."""

    model_id: uuid.UUID = Field(alias="modelId")
    glb_key: str = Field(alias="glbKey", min_length=1)
    preview_key: str = Field(alias="previewKey", min_length=1)
    vertex_count: int = Field(alias="vertexCount", ge=0)
    face_count: int = Field(alias="faceCount", ge=0)
    bounding_box: BoundingBox = Field(alias="boundingBox")
    has_uv: bool | None = Field(default=None, alias="hasUv")
    # Step 6.5c-1: a paint rebuild reports the version it produced and that
    # version's immutable artifacts (ADR 0010 §10). Absent for a plain upload.
    version: int | None = Field(default=None, alias="version", ge=1)
    version_glb_key: str | None = Field(default=None, alias="versionGlbKey", min_length=1)
    version_preview_key: str | None = Field(default=None, alias="versionPreviewKey", min_length=1)
    # Step 6.5c-3: UV analysis of the source model. Tiling and overlapping
    # unwraps are properties of the model (a stroke legitimately appears in
    # several places), so the UI warns instead of pretending the brush is broken.
    uv_out_of_range: float | None = Field(default=None, alias="uvOutOfRange", ge=0, le=1)
    uv_overlap_ratio: float | None = Field(default=None, alias="uvOverlapRatio", ge=0)
    uv_tiled: bool | None = Field(default=None, alias="uvTiled")
    uv_overlap: bool | None = Field(default=None, alias="uvOverlap")
    # "none" | "symmetric" | "strong": the UI picks the wording from this, so
    # the thresholds live in one place (Processing config).
    uv_overlap_level: str | None = Field(default=None, alias="uvOverlapLevel")
    reprocess: str | None = Field(default=None, alias="reprocess")


class TextureTarget(BaseModel):
    """One painted material of a version (step 6.5c-3).

    ``materialIndex`` is the index in the GLB ``materials`` array — the same
    index the browser raycasts out of the geometry groups.
    """

    model_config = ConfigDict(extra="ignore")

    material_index: int = Field(alias="materialIndex", ge=0)
    texture_key: str = Field(alias="textureKey", min_length=1)
    width: int = Field(ge=1)
    height: int = Field(ge=1)
    size_bytes: int = Field(alias="sizeBytes", ge=1)


class TextureUpdated(EventBase):
    """``TextureUpdated``: a painted texture became current; rebuild the GLB.

    Step 6.5c-3 (ADR 0010 поправка 6.5c-3): a version paints a LIST of
    materials, each with its own PNG. The worker replaces the baseColor of
    exactly those materials and re-renders the preview. ``sourceGlbKey`` is
    optional — when it is missing the worker rebuilds from the model's
    original GLB.
    """

    model_id: uuid.UUID = Field(alias="modelId")
    owner_id: uuid.UUID = Field(alias="ownerId")
    version: int = Field(ge=1)
    kind: str = Field(min_length=1)
    targets: list[TextureTarget] = Field(min_length=1)
    source_glb_key: str | None = Field(default=None, alias="sourceGlbKey")


class ModelProcessingFailed(EventBase):
    """``ModelProcessingFailed``: the worker could not process the file."""

    model_id: uuid.UUID = Field(alias="modelId")
    code: str = Field(min_length=1)
    reason: str = Field(min_length=1)


class AtlasRequested(EventBase):
    """``AtlasRequested``: build the temporary drawing unwrap (ADR 0027).

    Settings the worker must honour: ``maxAtlasSize`` (Models picks it from the
    user's limits; the worker still chooses the SMALLEST power of two that keeps
    the original texel density) and ``maxTriangles`` (a hard cap above which the
    request fails with ``atlas_too_large`` instead of burning minutes).
    """

    model_id: uuid.UUID = Field(alias="modelId")
    owner_id: uuid.UUID = Field(alias="ownerId")
    source_glb_key: str = Field(alias="sourceGlbKey", min_length=1)
    atlas_version: int = Field(alias="atlasVersion", ge=1)
    max_atlas_size: int | None = Field(default=None, alias="maxAtlasSize", ge=1024, le=4096)
    max_triangles: int | None = Field(default=None, alias="maxTriangles", ge=1000)


class AtlasTarget(BaseModel):
    """One material's baked atlas PNG."""

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    material_index: int = Field(alias="materialIndex", ge=0)
    texture_key: str = Field(alias="textureKey", min_length=1)
    width: int = Field(ge=1)
    height: int = Field(ge=1)
    size_bytes: int = Field(alias="sizeBytes", ge=1)


class AtlasMetrics(BaseModel):
    """Numbers the UI shows (ADR 0027 §2.3)."""

    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    chart_count: int = Field(alias="chartCount", ge=1)
    fill_ratio: float = Field(alias="fillRatio", ge=0, le=1)
    triangle_count: int = Field(alias="triangleCount", ge=1)
    bake_ms: float = Field(alias="bakeMs", ge=0)
    total_ms: float = Field(alias="totalMs", ge=0)


class AtlasReady(EventBase):
    """``AtlasReady``: the unwrap GLB and the baked atlases are stored."""

    model_id: uuid.UUID = Field(alias="modelId")
    owner_id: uuid.UUID = Field(alias="ownerId")
    atlas_version: int = Field(alias="atlasVersion", ge=1)
    glb_key: str = Field(alias="glbKey", min_length=1)
    targets: list[AtlasTarget] = Field(min_length=1)
    metrics: AtlasMetrics


class AtlasFailed(EventBase):
    """``AtlasFailed``: the unwrap could not be built (stable ``atlas_*`` code)."""

    model_id: uuid.UUID = Field(alias="modelId")
    owner_id: uuid.UUID = Field(alias="ownerId")
    atlas_version: int = Field(alias="atlasVersion", ge=1)
    code: str = Field(min_length=1)
    reason: str = Field(min_length=1)


def parse_uploaded_event(body: bytes) -> ModelUploaded:
    """Parse a ``ModelUploaded`` message.

    Raises:
        InvalidEventError: broken JSON, a schema violation, or a
            ``schemaVersion`` this worker does not understand.
    """
    payload = _decode(body)
    try:
        event = ModelUploaded.model_validate(payload)
    except ValidationError as exc:
        raise InvalidEventError(f"invalid ModelUploaded event: {exc}") from exc

    if event.schema_version != SCHEMA_VERSION:
        raise InvalidEventError(
            f"unsupported schemaVersion {event.schema_version} (expected {SCHEMA_VERSION})"
        )

    return event


def parse_atlas_requested_event(body: bytes) -> AtlasRequested:
    """Parse an ``AtlasRequested`` message (same rules as ModelUploaded)."""
    payload = _decode(body)
    try:
        event = AtlasRequested.model_validate(payload)
    except ValidationError as exc:
        raise InvalidEventError(f"invalid AtlasRequested event: {exc}") from exc

    if event.schema_version != SCHEMA_VERSION:
        raise InvalidEventError(
            f"unsupported schemaVersion {event.schema_version} (expected {SCHEMA_VERSION})"
        )

    return event


def parse_texture_event(body: bytes) -> TextureUpdated:
    """Parse a ``TextureUpdated`` message (same rules as ModelUploaded)."""
    payload = _decode(body)
    try:
        event = TextureUpdated.model_validate(payload)
    except ValidationError as exc:
        raise InvalidEventError(f"invalid TextureUpdated event: {exc}") from exc

    if event.schema_version != SCHEMA_VERSION:
        raise InvalidEventError(
            f"unsupported schemaVersion {event.schema_version} (expected {SCHEMA_VERSION})"
        )

    return event


def _decode(body: bytes) -> Any:
    try:
        return json.loads(body)
    except (ValueError, UnicodeDecodeError) as exc:
        raise InvalidEventError(f"message is not valid JSON: {exc}") from exc
