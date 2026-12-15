"""Temporary drawing unwrap + bake (step 6.5d-4a, ADR 0027).

What is pinned here:

* the bake really produces a NON-overlapping, non-tiling unwrap — the whole
  point of the feature — checked with the production overlap metric
  (``processing.uvanalysis``: ratio 1.0, out-of-range 0);
* the atlas size follows the texel-density rule (never coarser than the source,
  never above the caller's ceiling);
* padding fills the texels around an island (bilinear filtering must not read
  black at a seam);
* unsupported input is refused with a stable ``atlas_*`` code instead of a
  broken model;
* the bake is deterministic: a redelivered event overwrites the same keys with
  the same bytes (idempotency requirement of ADR 0023/0027).
"""

from __future__ import annotations

import json
import struct
import uuid
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from processing.config import Settings
from processing.events import AtlasRequested
from processing.sandbox import run_atlas_task
from processing.uvanalysis import analyse_glb
from processing.uvbake import (
    ATLAS_SIZES,
    PADDING_TEXELS,
    AtlasError,
    _bake_material,
    _choose_atlas_size,
    bake_atlas,
)
from processing.worker import ProcessingWorker

# ---------------------------------------------------------------------------
# Synthetic GLBs
# ---------------------------------------------------------------------------


def _png(width: int, height: int, colour: tuple[int, int, int]) -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (width, height), colour).save(buffer, format="PNG")
    return buffer.getvalue()


def _build_glb(
    positions: list[float],
    uvs: list[float],
    indices: list[int],
    texture_png: bytes,
    *,
    extra_attributes: dict[str, int] | None = None,
) -> bytes:
    """A single-primitive GLB with one embedded baseColor texture."""
    position_bytes = struct.pack(f"<{len(positions)}f", *positions)
    uv_bytes = struct.pack(f"<{len(uvs)}f", *uvs)
    index_bytes = struct.pack(f"<{len(indices)}I", *indices)

    binary = bytearray(position_bytes)
    views: list[dict[str, int]] = [
        {"buffer": 0, "byteOffset": 0, "byteLength": len(position_bytes)}
    ]
    accessors: list[dict[str, object]] = [
        {
            "bufferView": 0,
            "componentType": 5126,
            "count": len(positions) // 3,
            "type": "VEC3",
        }
    ]

    views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(uv_bytes)})
    accessors.append(
        {
            "bufferView": 1,
            "componentType": 5126,
            "count": len(uvs) // 2,
            "type": "VEC2",
        }
    )
    binary.extend(uv_bytes)

    views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(index_bytes)})
    accessors.append(
        {
            "bufferView": 2,
            "componentType": 5125,
            "count": len(indices),
            "type": "SCALAR",
        }
    )
    binary.extend(index_bytes)

    views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(texture_png)})
    image_view = len(views) - 1
    binary.extend(texture_png)

    attributes: dict[str, int] = {"POSITION": 0, "TEXCOORD_0": 1}
    if extra_attributes:
        attributes.update(extra_attributes)
    document = {
        "asset": {"version": "2.0"},
        "materials": [
            {
                "pbrMetallicRoughness": {
                    "baseColorTexture": {"index": 0},
                    "metallicFactor": 0.0,
                    "roughnessFactor": 1.0,
                }
            }
        ],
        "textures": [{"source": 0, "sampler": 0}],
        "samplers": [{"magFilter": 9729, "minFilter": 9987}],
        "images": [{"bufferView": image_view, "mimeType": "image/png"}],
        "meshes": [{"primitives": [{"attributes": attributes, "indices": 2, "material": 0}]}],
        "accessors": accessors,
        "bufferViews": views,
        "buffers": [{"byteLength": len(binary)}],
    }

    json_bytes = json.dumps(document, separators=(",", ":")).encode()
    while len(json_bytes) % 4:
        json_bytes += b" "
    while len(binary) % 4:
        binary.append(0)
    total = 12 + 8 + len(json_bytes) + 8 + len(binary)
    return (
        b"glTF"
        + struct.pack("<II", 2, total)
        + struct.pack("<I", len(json_bytes))
        + b"JSON"
        + json_bytes
        + struct.pack("<I", len(binary))
        + b"BIN\x00"
        + bytes(binary)
    )


def _mirrored_glb() -> bytes:
    """Two quads that OVERLAP in UV (the "gloves" bug) — 4 triangles."""
    # Quad A at z=0, quad B far away at z=5, both mapped to the same UV square.
    positions = [
        -1, -1, 0, 0, -1, 0, 0, 1, 0, -1, 1, 0,  # A
        0, -1, 5, 1, -1, 5, 1, 1, 5, 0, 1, 5,  # B
    ]
    uvs = [
        0.05, 0.05, 0.45, 0.05, 0.45, 0.45, 0.05, 0.45,
        0.05, 0.05, 0.45, 0.05, 0.45, 0.45, 0.05, 0.45,
    ]
    indices = [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]
    return _build_glb(positions, uvs, indices, _png(64, 64, (20, 120, 200)))


def _tiled_glb() -> bytes:
    """One quad with UVs in [0, 3]: the tiling case the product warns about."""
    positions = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]
    uvs = [0, 0, 3, 0, 3, 3, 0, 3]
    return _build_glb(positions, uvs, [0, 1, 2, 0, 2, 3], _png(32, 32, (200, 60, 40)))


# ---------------------------------------------------------------------------
# Stateless pieces
# ---------------------------------------------------------------------------


def test_atlas_size_follows_the_texel_density_rule() -> None:
    # A 256² source over one square unit: 256 texels per unit. A perfect unwrap
    # of the same area needs 256² as well, so the smallest allowed atlas (1024)
    # already satisfies it.
    assert (
        _choose_atlas_size(
            area3=1.0,
            original_uv_area=1.0,
            new_uv_area=1.0,
            texture_width=256,
            texture_height=256,
            max_atlas_size=2048,
        )
        == ATLAS_SIZES[0]
    )
    # A 2048² source over the same area needs 2048 texels per unit: 1024 would be
    # coarser, so 2048 must be chosen...
    assert (
        _choose_atlas_size(
            area3=1.0,
            original_uv_area=1.0,
            new_uv_area=1.0,
            texture_width=2048,
            texture_height=2048,
            max_atlas_size=4096,
        )
        == 2048
    )
    # ...but never above the caller's ceiling (a downgraded density is accepted
    # there instead of silently growing the atlas).
    assert (
        _choose_atlas_size(
            area3=1.0,
            original_uv_area=1.0,
            new_uv_area=1.0,
            texture_width=4096,
            texture_height=4096,
            max_atlas_size=2048,
        )
        == 2048
    )


def test_padding_fills_the_texels_around_an_island(tmp_path: Path) -> None:
    """A texel just outside the island must carry the border colour, not black."""
    positions = np.array([[-1, -1, 0], [1, -1, 0], [1, 1, 0], [-1, 1, 0]], dtype=np.float32)
    uvs = np.array([0.1, 0.1, 0.4, 0.1, 0.4, 0.4, 0.1, 0.4], dtype=np.float32)
    indices = np.array([0, 1, 2, 0, 2, 3], dtype=np.uint32)

    primitive = _primitive(positions, uvs.reshape(-1, 2), indices)
    image = np.full((8, 8, 3), 0.5, dtype=np.float32)
    canvas, fill = _bake_material([primitive], image, 256, PADDING_TEXELS)

    assert fill > 0
    # Right edge of the island is at u = 0.4 -> texel 102 (rows 25..102); the
    # padding must reach at least a few texels further at the same height.
    right_edge = canvas[64, 105]
    assert right_edge.min() > 0.4, f"padding missing, got {right_edge}"
    # Far outside (the rest of the atlas) stays black — the bake must not paint
    # the whole atlas.
    assert canvas[10, 10].max() == 0


# ---------------------------------------------------------------------------
# Whole-model bakes
# ---------------------------------------------------------------------------


def test_baked_unwrap_has_no_overlap_and_no_tiling(tmp_path: Path) -> None:
    source = tmp_path / "mirrored.glb"
    source.write_bytes(_mirrored_glb())

    result = bake_atlas(source, tmp_path / "out", max_atlas_size=1024)

    assert result.triangle_count == 4
    assert result.chart_count >= 1
    assert 0 < result.fill_ratio <= 1
    assert result.glb_path.is_file()
    assert result.targets and result.targets[0].width in ATLAS_SIZES

    report = analyse_glb(result.glb_path, grid=512)
    assert report.out_of_range == 0, "the unwrap must not tile"
    assert report.overlap_ratio == pytest.approx(1.0, abs=0.05), "the unwrap must not overlap"
    assert report.tiled is False
    assert report.overlap is False


def test_tiled_source_becomes_a_clean_unwrap(tmp_path: Path) -> None:
    source = tmp_path / "tiled.glb"
    source.write_bytes(_tiled_glb())

    result = bake_atlas(source, tmp_path / "out", max_atlas_size=1024)
    report = analyse_glb(result.glb_path, grid=256)

    assert report.out_of_range == 0
    assert report.overlap_ratio == pytest.approx(1.0, abs=0.05)


def test_bake_is_deterministic_and_reuses_the_same_keys(tmp_path: Path) -> None:
    """A redelivered AtlasRequested overwrites the same keys with the same bytes."""
    source = tmp_path / "mirrored.glb"
    source.write_bytes(_mirrored_glb())

    first = bake_atlas(source, tmp_path / "a", max_atlas_size=1024)
    second = bake_atlas(source, tmp_path / "b", max_atlas_size=1024)

    assert first.glb_path.read_bytes() == second.glb_path.read_bytes()
    assert first.targets[0].png_path.read_bytes() == second.targets[0].png_path.read_bytes()
    assert first.chart_count == second.chart_count


@pytest.mark.parametrize(
    ("mutation", "code"),
    [
        ("morph", "atlas_unsupported_feature"),
        ("colour", "atlas_unsupported_feature"),
        ("external", "atlas_unsupported_feature"),
    ],
)
def test_unsupported_input_is_refused_with_a_stable_code(
    tmp_path: Path, mutation: str, code: str
) -> None:
    source = tmp_path / "input.glb"
    payload = _build_glb(
        [-1, -1, 0, 1, -1, 0, 1, 1, 0],
        [0, 0, 1, 0, 1, 1],
        [0, 1, 2],
        _png(16, 16, (10, 10, 10)),
    )
    document = json.loads(_glb_json(payload))
    if mutation == "morph":
        document["meshes"][0]["primitives"][0]["targets"] = [{"POSITION": 0}]
    elif mutation == "colour":
        document["meshes"][0]["primitives"][0]["attributes"]["COLOR_0"] = 0
    else:
        document["images"][0] = {"uri": "https://example.com/texture.png"}
    source.write_bytes(_replace_glb_json(payload, document))

    with pytest.raises(AtlasError) as error:
        bake_atlas(source, tmp_path / "out", max_atlas_size=1024)

    assert error.value.code == code


def test_too_many_triangles_is_refused_before_the_heavy_work(tmp_path: Path) -> None:
    source = tmp_path / "mirrored.glb"
    source.write_bytes(_mirrored_glb())

    with pytest.raises(AtlasError) as error:
        bake_atlas(source, tmp_path / "out", max_atlas_size=1024, max_triangles=2)

    assert error.value.code == "atlas_too_large"


# ---------------------------------------------------------------------------
# Real fixtures (skipped when the stand does not have them)
# ---------------------------------------------------------------------------

FIXTURES = Path(__file__).resolve().parents[3] / ".tmp" / "fixtures"


@pytest.mark.skipif(not (FIXTURES / "mario.glb").is_file(), reason="fixture not available")
def test_mario_real_model_gets_a_clean_unwrap(tmp_path: Path) -> None:
    result = bake_atlas(FIXTURES / "mario.glb", tmp_path, max_atlas_size=2048)

    report = analyse_glb(result.glb_path, grid=512)
    assert report.out_of_range == 0
    assert report.overlap_ratio == pytest.approx(1.0, abs=0.05)
    assert report.level == "none"
    assert result.chart_count > 1
    assert 0.3 < result.fill_ratio <= 1
    assert len(result.targets) >= 1


@pytest.mark.skipif(not (FIXTURES / "spiderman.glb").is_file(), reason="fixture not available")
def test_spiderman_real_model_gets_a_clean_unwrap(tmp_path: Path) -> None:
    result = bake_atlas(FIXTURES / "spiderman.glb", tmp_path, max_atlas_size=2048)

    report = analyse_glb(result.glb_path, grid=512)
    assert report.out_of_range == 0
    assert report.overlap_ratio == pytest.approx(1.0, abs=0.05)
    assert result.triangle_count == 195_498
    assert len(result.targets) >= 1


# ---------------------------------------------------------------------------
# Sandbox + worker
# ---------------------------------------------------------------------------


def test_sandboxed_atlas_task_returns_metrics_and_outputs(tmp_path: Path) -> None:
    source = tmp_path / "mirrored.glb"
    source.write_bytes(_mirrored_glb())

    result = run_atlas_task(
        source,
        tmp_path / "sandbox",
        atlas_version=1,
        max_atlas_size=1024,
        max_triangles=10_000,
        timeout_seconds=60,
        memory_limit_mb=2048,
    )

    assert result.triangles == 4
    assert result.charts >= 1
    assert result.glb_path.is_file()
    assert result.targets
    assert result.total_ms > 0


def test_sandboxed_atlas_task_kills_the_child_on_timeout(tmp_path: Path) -> None:
    source = tmp_path / "mirrored.glb"
    source.write_bytes(_mirrored_glb())

    # A 1 ms budget guarantees the child is still importing numpy when the
    # sandbox kills it: the failure must be the stable atlas_timeout code, never
    # a raw crash or a hung worker.
    with pytest.raises(Exception) as error:
        run_atlas_task(
            source,
            tmp_path / "sandbox",
            atlas_version=1,
            max_atlas_size=1024,
            max_triangles=10_000,
            timeout_seconds=0.001,
            memory_limit_mb=2048,
        )

    assert getattr(error.value, "code", None) == "atlas_timeout"


class _Storage:
    def __init__(self, payload: bytes) -> None:
        self._payload = payload
        self.uploads: list[tuple[str, str]] = []

    def download_to_file(self, key: str, dest: Path) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(self._payload)

    def upload_file(self, local_path: Path, key: str, content_type: str) -> None:
        self.uploads.append((key, content_type))


class _Publisher:
    def __init__(self) -> None:
        self.events: list[tuple[str, dict]] = []

    async def publish(self, exchange: str, body: str) -> None:
        self.events.append((exchange, json.loads(body)))


@pytest.mark.asyncio
async def test_atlas_requested_publishes_atlas_ready_with_uploads() -> None:
    storage = _Storage(_mirrored_glb())
    publisher = _Publisher()
    settings = Settings(PROCESSING_FAKE=True, ATLAS_TIMEOUT_SECONDS=120)
    worker = ProcessingWorker(settings, storage, publisher)  # type: ignore[arg-type]

    owner_id = uuid.uuid4()
    model_id = uuid.uuid4()
    event = AtlasRequested(
        eventId=uuid.uuid4(),
        correlationId=uuid.uuid4(),
        occurredAt=datetime.now(UTC),
        schemaVersion=1,
        modelId=model_id,
        ownerId=owner_id,
        sourceGlbKey=f"{owner_id}/{model_id}/original/model.glb",
        atlasVersion=1,
        maxAtlasSize=1024,
        maxTriangles=10_000,
    )

    await worker.handle(event.to_json().encode())

    assert [exchange for exchange, _ in publisher.events] == ["AtlasReady"]
    payload = publisher.events[0][1]
    assert payload["atlasVersion"] == 1
    assert payload["glbKey"] == f"{owner_id}/{model_id}/processed/atlas/model.glb"
    assert payload["targets"][0]["textureKey"] == f"{owner_id}/{model_id}/textures/atlas/m0.png"
    assert payload["metrics"]["chartCount"] >= 1
    keys = {key for key, _ in storage.uploads}
    assert payload["glbKey"] in keys
    assert all(
        content_type == "image/png"
        for key, content_type in storage.uploads
        if "/textures/atlas/m" in key
    )


@pytest.mark.asyncio
async def test_atlas_requested_publishes_atlas_failed_for_a_bad_file() -> None:
    storage = _Storage(b"not a glb at all")
    publisher = _Publisher()
    settings = Settings(PROCESSING_FAKE=True)
    worker = ProcessingWorker(settings, storage, publisher)  # type: ignore[arg-type]

    event = AtlasRequested(
        eventId=uuid.uuid4(),
        correlationId=uuid.uuid4(),
        occurredAt=datetime.now(UTC),
        schemaVersion=1,
        modelId=uuid.uuid4(),
        ownerId=uuid.uuid4(),
        sourceGlbKey="owner/model/original/broken.glb",
        atlasVersion=1,
        maxAtlasSize=1024,
        maxTriangles=10_000,
    )

    await worker.handle(event.to_json().encode())

    assert [exchange for exchange, _ in publisher.events] == ["AtlasFailed"]
    payload = publisher.events[0][1]
    assert payload["code"] in {"atlas_invalid", "atlas_failed", "atlas_memory"}
    assert storage.uploads == []


@pytest.mark.asyncio
async def test_invalid_atlas_event_is_rejected_for_the_dlq() -> None:
    """A malformed AtlasRequested must raise InvalidEventError (broker -> DLQ).

    A message that can never succeed must not be retried: the broker layer turns
    InvalidEventError into a dead letter, exactly like the upload contract does.
    """
    from processing.events import InvalidEventError

    storage = _Storage(_mirrored_glb())
    publisher = _Publisher()
    worker = ProcessingWorker(Settings(PROCESSING_FAKE=True), storage, publisher)  # type: ignore[arg-type]

    payload = {
        "eventId": str(uuid.uuid4()),
        "correlationId": str(uuid.uuid4()),
        "occurredAt": datetime.now(UTC).isoformat(),
        "schemaVersion": 1,
        "modelId": str(uuid.uuid4()),
        "ownerId": str(uuid.uuid4()),
        # sourceGlbKey intentionally missing.
        "atlasVersion": 1,
    }

    with pytest.raises(InvalidEventError):
        await worker.handle(json.dumps(payload).encode())

    assert publisher.events == []


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _glb_json(payload: bytes) -> str:
    length = struct.unpack_from("<I", payload, 12)[0]
    return payload[20 : 20 + length].decode("utf-8")


def _replace_glb_json(payload: bytes, document: dict) -> bytes:
    json_bytes = json.dumps(document, separators=(",", ":")).encode()
    while len(json_bytes) % 4:
        json_bytes += b" "
    binary_offset = 20 + struct.unpack_from("<I", payload, 12)[0]
    binary_length = struct.unpack_from("<I", payload, binary_offset)[0]
    binary = payload[binary_offset + 8 : binary_offset + 8 + binary_length]
    total = 12 + 8 + len(json_bytes) + 8 + len(binary)
    return (
        b"glTF"
        + struct.pack("<II", 2, total)
        + struct.pack("<I", len(json_bytes))
        + b"JSON"
        + json_bytes
        + struct.pack("<I", len(binary))
        + b"BIN\x00"
        + binary
    )


def _primitive(positions: np.ndarray, uvs: np.ndarray, indices: np.ndarray) -> object:
    """One unwrapped input for `_bake_material` (identity unwrap = the same UV)."""
    from processing.uvbake import _Input

    item = _Input(
        mesh_index=0,
        primitive_index=0,
        material_index=0,
        arrays={
            "positions": positions,
            "indices": indices,
            "original_uv": uvs,
        },
        transform=np.eye(3, dtype=np.float64),
    )
    item.new_positions = positions
    item.new_uv = uvs
    item.new_indices = indices
    return item
