"""Temporary drawing unwrap + baseColor bake (step 6.5d-4a, ADR 0027).

The product problem: a model whose own unwrap tiles, mirrors or overlaps cannot
be painted reliably — one texel belongs to several points of the surface, so a
stroke appears in several places at once (Mario's gloves, Spider-Man's mirrored
halves). The fix is a SECOND, non-overlapping unwrap built once per model and
stored: painting happens on it, and every paint version references the same
atlas (ADR 0027 §3.2).

This module is the worker half:

1. ``xatlas`` unwraps every material into a non-overlapping atlas (MIT, wheels
   for cp310-cp314, no compilation at install time — ADR 0027 §2.1);
2. the ORIGINAL baseColor texture is baked into the new atlas: for every atlas
   texel inside a triangle the barycentric position maps back to the original
   UV triangle, and the colour is sampled bilinearly (KHR_texture_transform and
   REPEAT honoured);
3. the atlas size keeps the ORIGINAL texel density: the smallest power of two
   from {1024, 2048, 4096} that is not coarser than the source texture, capped
   by the caller's limit (ADR 0027 §5, decision 2026-12-15);
4. islands get ``PADDING_TEXELS`` (16 above 1024) of padding so bilinear
   filtering does not bleed black into a seam;
5. the result is a GLB with the new UVs in ``TEXCOORD_0`` (the original UVs are
   NOT kept: «Исходная» keeps the untouched upload), the baked atlases embedded
   as WebP q90, and MATTE materials — normals/roughness/occlusion/metallic are
   not transferred (ADR 0010 поправка 6.5c-1).

Everything here treats the GLB as untrusted input: unsupported features are
refused with a stable code instead of producing a broken model, and the work is
bounded by the caller (sandbox: rlimit + timeout, see ``sandbox.run_atlas_task``).
"""

from __future__ import annotations

import json
import math
import struct
import time
from dataclasses import dataclass, field
from io import BytesIO
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

#: Component type -> numpy dtype (glTF 2.0 §3.6.2.2).
_DTYPES = {
    5120: np.int8,
    5121: np.uint8,
    5122: np.int16,
    5123: np.uint16,
    5125: np.uint32,
    5126: np.float32,
}
_COMPONENTS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}

#: Atlas sizes we are allowed to choose from (powers of two, ADR 0027 §5).
ATLAS_SIZES: tuple[int, ...] = (1024, 2048, 4096)

#: Padding around an island: keeps bilinear filtering off the seam. Not tied to
#: the brush radius — a wide brush is clipped by the 3D sphere (step 6.5c-3c).
PADDING_TEXELS = 8
PADDING_TEXELS_LARGE = 16

#: Quality of the WebP inside the atlas GLB (S3 keeps lossless PNG atlases).
WEBP_QUALITY = 90

#: Attributes carried over to the rebuilt primitives. Anything else (morph
#: targets, custom attributes) is refused as unsupported rather than dropped.
_CARRIED_ATTRIBUTES = (
    "POSITION",
    "NORMAL",
    "TANGENT",
    "JOINTS_0",
    "WEIGHTS_0",
    "TEXCOORD_0",
    "TEXCOORD_1",
    # Extra UV sets are carried over untouched: a material may reference them
    # (e.g. for a normal map we strip anyway), and dropping them would change
    # the geometry semantics. The baseColor of the atlas always uses TEXCOORD_0.
    "TEXCOORD_2",
    "TEXCOORD_3",
)

#: Compression extensions we cannot unpack here (they would need a decoder).
_UNSUPPORTED_EXTENSIONS = (
    "KHR_draco_mesh_compression",
    "EXT_meshopt_compression",
    "KHR_texture_basisu",
    "EXT_texture_webp",
)


class AtlasError(Exception):
    """A stable, user-facing failure (``atlas_*`` code from the contract)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class AtlasTarget:
    """One baked atlas: material index, PNG path and dimensions."""

    material_index: int
    png_path: Path
    width: int
    height: int


@dataclass
class BakeResult:
    """Whatever the worker needs to upload and report."""

    glb_path: Path
    targets: list[AtlasTarget]
    triangle_count: int
    chart_count: int
    fill_ratio: float
    bake_ms: float
    total_ms: float
    atlas_sizes: dict[int, int] = field(default_factory=dict)


@dataclass
class _Glb:
    document: dict[str, Any]
    binary: bytes


def bake_atlas(
    source: Path,
    output_dir: Path,
    *,
    atlas_version: int = 1,
    max_atlas_size: int = 2048,
    max_triangles: int = 300_000,
) -> BakeResult:
    """Unwraps ``source`` and bakes its baseColor textures (ADR 0027).

    Args:
        source: the model's ORIGINAL GLB (never a processed/painted result).
        output_dir: where ``model.glb`` and ``m{materialIndex}.png`` are written.
        atlas_version: algorithm version; part of the log/metrics only.
        max_atlas_size: ceiling for one material's atlas (1024..4096).
        max_triangles: hard cap; above it the call fails with
            ``atlas_too_large`` before any heavy work starts.

    Raises:
        AtlasError: with a stable ``atlas_*`` code (never a raw exception).
    """
    started = time.perf_counter()
    output_dir.mkdir(parents=True, exist_ok=True)

    glb = _read_glb(source)
    _reject_unsupported(glb.document)

    triangle_count = _triangle_count(glb)
    if triangle_count > max_triangles:
        raise AtlasError(
            "atlas_too_large",
            f"Модель содержит {triangle_count} треугольников — больше лимита "
            f"{max_triangles}. Временная развёртка для неё не строится.",
        )
    if triangle_count == 0:
        raise AtlasError("atlas_invalid", "В модели нет треугольников для развёртки.")

    # ---- 1. unwrap per MATERIAL (not per primitive) ------------------------
    # A material may be used by several primitives (Spider-Man's suit is split
    # into 10 meshes that share a few materials). Unwrapping each primitive on
    # its own would pack every one of them into [0,1] and they would overlap —
    # exactly the bug this feature exists to remove. So all primitives of one
    # material are merged, unwrapped together, and split back for writing.
    bake_started = time.perf_counter()
    inputs = _collect_inputs(glb)
    if not inputs:
        raise AtlasError(
            "atlas_invalid", "В модели нет геометрии с UV: развёртку строить не из чего."
        )

    batches: dict[int, list[_Input]] = {}
    for item in inputs:
        batches.setdefault(item.material_index, []).append(item)

    chart_total = 0
    fill_ratios: list[float] = []
    targets: list[AtlasTarget] = []
    atlas_sizes: dict[int, int] = {}

    for material_index in sorted(batches):
        items = batches[material_index]
        merged_positions = np.concatenate([item.arrays["positions"] for item in items])
        merged_indices = []
        offset = 0
        for item in items:
            merged_indices.append(item.arrays["indices"] + offset)
            offset += int(item.arrays["positions"].shape[0])
        merged_indices_array = np.concatenate(merged_indices).astype(np.uint32)

        vmap, new_indices, new_uv = _unwrap(merged_positions, merged_indices_array)
        chart_total += _count_islands(new_uv, new_indices)

        new_positions = merged_positions[vmap]
        merged_attributes = _merge_attributes(items, vmap, int(merged_positions.shape[0]))
        triangle_cursor = 0
        for item in items:
            triangles = int(item.arrays["indices"].size // 3)
            local = new_indices[triangle_cursor * 3 : (triangle_cursor + triangles) * 3]
            triangle_cursor += triangles
            _attach_unwrap(item, local, new_uv, new_positions, merged_attributes)

        image = _material_image(glb, material_index)
        if image is None:
            # No texture at all: the material looks like its baseColorFactor, so
            # that is exactly what the atlas gets. Without this one untextured
            # material (Spider-Man's m9) would refuse the whole unwrap. An
            # EXTERNAL image is a different case and is refused earlier.
            image = _solid_colour(glb.document, material_index)

        area3 = sum(
            _triangle_area_3d(item.original_positions, item.original_indices) for item in items
        )
        original_uv_area = sum(
            _triangle_area_uv(item.original_uv, item.original_indices) for item in items
        )
        new_uv_area = _triangle_area_uv(new_uv, new_indices)
        size = _choose_atlas_size(
            area3=area3,
            original_uv_area=original_uv_area,
            new_uv_area=new_uv_area,
            texture_width=image.shape[1],
            texture_height=image.shape[0],
            max_atlas_size=max_atlas_size,
        )
        atlas_sizes[material_index] = size
        padding = PADDING_TEXELS_LARGE if size >= 2048 else PADDING_TEXELS
        canvas, filled = _bake_material(items, image, size, padding)
        fill_ratios.append(filled)

        png_path = output_dir / f"m{material_index}.png"
        Image.fromarray((canvas * 255.0).round().astype(np.uint8), mode="RGB").save(png_path)
        targets.append(
            AtlasTarget(
                material_index=material_index,
                png_path=png_path,
                width=size,
                height=size,
            )
        )

    bake_ms = (time.perf_counter() - bake_started) * 1000.0

    # ---- 3. atlas GLB ------------------------------------------------------
    glb_path = output_dir / "model.glb"
    _write_glb(glb, glb_path, inputs, targets)

    total_ms = (time.perf_counter() - started) * 1000.0
    return BakeResult(
        glb_path=glb_path,
        targets=targets,
        triangle_count=triangle_count,
        chart_count=max(1, chart_total),
        fill_ratio=min(1.0, max(0.0, sum(fill_ratios) / len(fill_ratios))) if fill_ratios else 0.0,
        bake_ms=bake_ms,
        total_ms=total_ms,
        atlas_sizes=atlas_sizes,
    )


# ---------------------------------------------------------------------------
# GLB reading
# ---------------------------------------------------------------------------


def _read_glb(path: Path) -> _Glb:
    raw = path.read_bytes()
    if len(raw) < 12:
        raise AtlasError("atlas_invalid", "Файл не является GLB.")
    magic, version, _length = struct.unpack_from("<III", raw, 0)
    if magic != 0x46546C67 or version != 2:
        raise AtlasError("atlas_invalid", "Файл не является GLB версии 2.")

    offset = 12
    document: dict[str, Any] | None = None
    binary = b""
    while offset + 8 <= len(raw):
        chunk_length, chunk_type = struct.unpack_from("<II", raw, offset)
        chunk = raw[offset + 8 : offset + 8 + chunk_length]
        if chunk_type == 0x4E4F534A:
            try:
                document = json.loads(chunk.decode("utf-8"))
            except ValueError as exc:
                raise AtlasError("atlas_invalid", "Повреждённый JSON-чанк GLB.") from exc
        elif chunk_type == 0x004E4942:
            binary = chunk
        offset += 8 + chunk_length + ((4 - chunk_length % 4) % 4)

    if document is None:
        raise AtlasError("atlas_invalid", "В GLB нет JSON-чанка.")
    return _Glb(document=document, binary=binary)


def _reject_unsupported(document: dict[str, Any]) -> None:
    """Refuses features this baker cannot carry over faithfully (ADR 0027 §3.4)."""
    extensions = set(document.get("extensionsUsed") or []) | set(
        document.get("extensionsRequired") or []
    )
    for name in _UNSUPPORTED_EXTENSIONS:
        if name in extensions:
            raise AtlasError(
                "atlas_unsupported_feature",
                f"Модель использует {name}: временная развёртка для неё пока не поддерживается.",
            )

    for mesh in document.get("meshes") or []:
        if mesh.get("weights") or (mesh.get("extras") or {}).get("targetNames"):
            raise AtlasError(
                "atlas_unsupported_feature",
                "Модель содержит морф-таргеты: временная развёртка для неё пока не поддерживается.",
            )
        for primitive in mesh.get("primitives") or []:
            attributes = primitive.get("attributes") or {}
            targets = primitive.get("targets") or []
            if targets:
                raise AtlasError(
                    "atlas_unsupported_feature",
                    "Модель содержит морф-таргеты: временная развёртка для неё "
                    "пока не поддерживается.",
                )
            if "COLOR_0" in attributes:
                raise AtlasError(
                    "atlas_unsupported_feature",
                    "Модель использует вершинные цвета (COLOR_0): они не переносятся "
                    "на запечённый атлас.",
                )
            for name in attributes:
                if name not in _CARRIED_ATTRIBUTES:
                    raise AtlasError(
                        "atlas_unsupported_feature",
                        f"Атрибут {name} не поддерживается временной развёрткой.",
                    )

    for image in document.get("images") or []:
        if image.get("bufferView") is None:
            raise AtlasError(
                "atlas_unsupported_feature",
                "Модель ссылается на внешние файлы текстур: запекание поддерживает "
                "только встроенные изображения.",
            )

    for accessor in document.get("accessors") or []:
        if accessor.get("sparse"):
            raise AtlasError(
                "atlas_unsupported_feature",
                "Модель использует sparse-аксессоры: временная развёртка для неё "
                "пока не поддерживается.",
            )


def _triangle_count(glb: _Glb) -> int:
    total = 0
    for mesh in glb.document.get("meshes") or []:
        for primitive in mesh.get("primitives") or []:
            total += _primitive_triangles(glb, primitive)
    return total


def _primitive_triangles(glb: _Glb, primitive: dict[str, Any]) -> int:
    attributes = primitive.get("attributes") or {}
    position = _accessor_array(glb, attributes.get("POSITION"))
    if position is None:
        return 0
    indices = _accessor_array(glb, primitive.get("indices"))
    count = indices.size if indices is not None else position.shape[0]
    return int(count // 3)


def _primitive_arrays(glb: _Glb, primitive: dict[str, Any]) -> dict[str, np.ndarray] | None:
    attributes = primitive.get("attributes") or {}
    position = _accessor_array(glb, attributes.get("POSITION"))
    if position is None:
        return None
    indices_accessor = primitive.get("indices")
    if isinstance(indices_accessor, int):
        indices = _accessor_array(glb, indices_accessor)
        if indices is None:
            return None
        indices = indices.reshape(-1).astype(np.uint32)
    else:
        indices = np.arange(position.shape[0], dtype=np.uint32)

    arrays: dict[str, np.ndarray] = {
        "positions": position.astype(np.float32),
        "indices": indices,
    }
    for name in _CARRIED_ATTRIBUTES:
        accessor = attributes.get(name)
        if not isinstance(accessor, int):
            continue
        value = _accessor_array(glb, accessor)
        if value is not None and value.shape[0] == position.shape[0]:
            arrays[name] = value
    return arrays


def _accessor_array(glb: _Glb, index: Any) -> np.ndarray | None:
    accessors = glb.document.get("accessors") or []
    views = glb.document.get("bufferViews") or []
    if not isinstance(index, int) or index < 0 or index >= len(accessors):
        return None
    accessor = accessors[index]
    dtype = _DTYPES.get(accessor.get("componentType"))
    kind = accessor.get("type")
    count = accessor.get("count")
    view_index = accessor.get("bufferView")
    if dtype is None or kind not in _COMPONENTS or not isinstance(count, int) or count <= 0:
        return None
    if not isinstance(view_index, int) or view_index < 0 or view_index >= len(views):
        return None
    view = views[view_index]
    width = _COMPONENTS[kind]
    item = np.dtype(dtype).itemsize * width
    stride = int(view.get("byteStride") or item)
    base = int(view.get("byteOffset") or 0) + int(accessor.get("byteOffset") or 0)
    needed = (count - 1) * stride + item
    if base < 0 or int(view.get("byteLength") or 0) < needed or base + needed > len(glb.binary):
        return None
    buffer = np.frombuffer(glb.binary, dtype=np.uint8, count=needed, offset=base)
    if stride == item:
        return buffer.view(dtype).reshape(count, width)
    out = np.empty((count, width), dtype=dtype)
    for row in range(count):
        out[row] = np.frombuffer(buffer[row * stride : row * stride + item], dtype=dtype)
    return out


def _texture_transform(document: dict[str, Any], material_index: int) -> tuple[int, np.ndarray]:
    """(texCoord set, 3x3 KHR_texture_transform) of a material's baseColor."""
    identity = np.eye(3, dtype=np.float64)
    materials = document.get("materials") or []
    if not 0 <= material_index < len(materials):
        return 0, identity
    pbr = materials[material_index].get("pbrMetallicRoughness") or {}
    info = pbr.get("baseColorTexture") or {}
    tex_coord = int(info.get("texCoord") or 0)
    raw = ((info.get("extensions") or {}).get("KHR_texture_transform")) or {}
    if not raw:
        return tex_coord, identity
    offset = raw.get("offset") or [0, 0]
    scale = raw.get("scale") or [1, 1]
    rotation = float(raw.get("rotation") or 0.0)
    cos, sin = math.cos(rotation), math.sin(rotation)
    return tex_coord, np.array(
        [
            [cos * scale[0], sin * scale[1], offset[0]],
            [-sin * scale[0], cos * scale[1], offset[1]],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )


def _solid_colour(document: dict[str, Any], material_index: int) -> np.ndarray:
    """1x1 image of the material's baseColorFactor (glTF default: white)."""
    factor = [1.0, 1.0, 1.0, 1.0]
    materials = document.get("materials") or []
    if 0 <= material_index < len(materials):
        pbr = materials[material_index].get("pbrMetallicRoughness") or {}
        raw = pbr.get("baseColorFactor")
        if isinstance(raw, list) and len(raw) == 4:
            factor = [float(v) for v in raw]
    rgb = np.array([factor[0], factor[1], factor[2]], dtype=np.float32)
    return np.clip(np.broadcast_to(rgb, (2, 2, 3)), 0.0, 1.0).copy()


def _material_image(glb: _Glb, material_index: int) -> np.ndarray | None:
    """The material's baseColor image as float RGB in [0, 1]."""
    materials = glb.document.get("materials") or []
    textures = glb.document.get("textures") or []
    images = glb.document.get("images") or []
    views = glb.document.get("bufferViews") or []
    if not 0 <= material_index < len(materials):
        return None
    pbr = materials[material_index].get("pbrMetallicRoughness") or {}
    info = pbr.get("baseColorTexture") or {}
    texture_index = info.get("index")
    if not isinstance(texture_index, int) or not 0 <= texture_index < len(textures):
        return None
    source = textures[texture_index].get("source")
    if not isinstance(source, int) or not 0 <= source < len(images):
        return None
    view_index = images[source].get("bufferView")
    if not isinstance(view_index, int) or not 0 <= view_index < len(views):
        return None
    view = views[view_index]
    base = int(view.get("byteOffset") or 0)
    raw = glb.binary[base : base + int(view.get("byteLength") or 0)]
    try:
        with Image.open(BytesIO(raw)) as image:
            pixels = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
    except Exception as exc:
        raise AtlasError(
            "atlas_unsupported_feature",
            f"Не удалось прочитать текстуру материала {material_index}.",
        ) from exc
    return pixels


# ---------------------------------------------------------------------------
# Unwrap + bake
# ---------------------------------------------------------------------------


def _unwrap(
    positions: np.ndarray, indices: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    import xatlas

    if indices.ndim == 1:
        indices = indices.reshape(-1, 3)
    try:
        vmapping, new_indices, uvs = xatlas.parametrize(
            np.ascontiguousarray(positions, dtype=np.float32),
            np.ascontiguousarray(indices, dtype=np.uint32),
        )
    except Exception as exc:
        raise AtlasError(
            "atlas_invalid",
            "Не удалось построить развёртку: геометрия модели некорректна.",
        ) from exc
    return (
        np.asarray(vmapping, dtype=np.uint32),
        np.asarray(new_indices, dtype=np.uint32).reshape(-1),
        np.asarray(uvs, dtype=np.float32),
    )


def _triangle_area_3d(positions: np.ndarray, indices: np.ndarray) -> float:
    tri = positions[np.asarray(indices).reshape(-1, 3)]
    cross = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    return float(0.5 * np.linalg.norm(cross, axis=1).sum())


def _triangle_area_uv(uv: np.ndarray, indices: np.ndarray) -> float:
    tri = uv[np.asarray(indices).reshape(-1, 3)]
    a = tri[:, 1] - tri[:, 0]
    b = tri[:, 2] - tri[:, 0]
    return float(0.5 * np.abs(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]).sum())


def _choose_atlas_size(
    *,
    area3: float,
    original_uv_area: float,
    new_uv_area: float,
    texture_width: int,
    texture_height: int,
    max_atlas_size: int,
) -> int:
    """Smallest power of two that keeps the ORIGINAL texel density.

    Density is "texels per unit of surface": ``sqrt(texels / area3)``. The bake
    must not be coarser than the source texture, otherwise the unwrap would
    visibly blur the model. When even ``max_atlas_size`` is coarser (a tiny
    source texture packed badly) the ceiling wins — a bigger atlas would only
    waste memory.
    """
    if area3 <= 0 or new_uv_area <= 0:
        return min(max_atlas_size, ATLAS_SIZES[0])

    original_density = math.sqrt(
        max(1e-12, original_uv_area * texture_width * texture_height) / area3
    )
    needed = math.ceil(math.sqrt(original_density**2 * area3 / new_uv_area))
    for size in ATLAS_SIZES:
        if size >= max(ATLAS_SIZES[0], needed) and size <= max_atlas_size:
            return size
    return max_atlas_size if max_atlas_size >= ATLAS_SIZES[0] else ATLAS_SIZES[0]


def _bake_material(
    inputs: list[_Input], image: np.ndarray, atlas: int, padding: int
) -> tuple[np.ndarray, float]:
    """Bakes every primitive of one material into a single atlas canvas."""
    canvas = np.zeros((atlas, atlas, 3), dtype=np.float32)
    painted = np.zeros((atlas, atlas), dtype=bool)

    for item in inputs:
        item.new_uv = np.asarray(item.new_uv)
        item.new_indices = np.asarray(item.new_indices)
        tri_uv = (
            item.new_uv[item.new_indices.reshape(-1, 3)].astype(np.float64) * atlas
        )
        flat_original = np.asarray(item.original_indices).reshape(-1, 3)
        tri_original = item.original_uv[flat_original].astype(np.float64).reshape(-1, 2)
        tri_original = _apply_transform(tri_original, item.transform).reshape(-1, 3, 2)

        for index in range(tri_uv.shape[0]):
            uv = tri_uv[index]
            min_x = max(0, math.floor(uv[:, 0].min()))
            max_x = min(atlas - 1, math.ceil(uv[:, 0].max()))
            min_y = max(0, math.floor(uv[:, 1].min()))
            max_y = min(atlas - 1, math.ceil(uv[:, 1].max()))
            if min_x > max_x or min_y > max_y:
                continue

            xs, ys = np.meshgrid(
                np.arange(min_x, max_x + 1, dtype=np.float64) + 0.5,
                np.arange(min_y, max_y + 1, dtype=np.float64) + 0.5,
            )
            ax, ay = uv[0]
            bx, by = uv[1]
            cx, cy = uv[2]
            det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
            if abs(det) < 1e-12:
                continue
            l1 = ((by - cy) * (xs - cx) + (cx - bx) * (ys - cy)) / det
            l2 = ((cy - ay) * (xs - cx) + (ax - cx) * (ys - cy)) / det
            l3 = 1.0 - l1 - l2
            inside = (l1 >= -1e-6) & (l2 >= -1e-6) & (l3 >= -1e-6)
            if not inside.any():
                continue

            original = tri_original[index]
            sample_uv = np.stack(
                [
                    l1[inside] * original[0, 0]
                    + l2[inside] * original[1, 0]
                    + l3[inside] * original[2, 0],
                    l1[inside] * original[0, 1]
                    + l2[inside] * original[1, 1]
                    + l3[inside] * original[2, 1],
                ],
                axis=1,
            )
            colors = _sample_bilinear(image, sample_uv)
            yy = ys[inside].astype(np.int64)
            xx = xs[inside].astype(np.int64)
            canvas[yy, xx] = colors
            painted[yy, xx] = True

    # Padding: extend the island border outwards, copying the border colour, so
    # a bilinear tap at a seam does not read black.
    for _ in range(max(0, padding)):
        grown = painted.copy()
        for shift_y, shift_x in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            source_mask = np.roll(painted, (shift_y, shift_x), axis=(0, 1))
            source_color = np.roll(canvas, (shift_y, shift_x), axis=(0, 1))
            take = source_mask & ~grown
            canvas[take] = source_color[take]
            grown |= take
        painted = grown

    return np.clip(canvas, 0.0, 1.0), float(painted.mean())


def _apply_transform(uv: np.ndarray, transform: np.ndarray) -> np.ndarray:
    homogeneous = np.concatenate([uv, np.ones((uv.shape[0], 1))], axis=1)
    return (homogeneous @ transform.T)[:, :2]


def _sample_bilinear(image: np.ndarray, uv: np.ndarray) -> np.ndarray:
    """Bilinear sample of an RGB float image with REPEAT wrapping."""
    height, width = image.shape[:2]
    x = (uv[:, 0] % 1.0) * width - 0.5
    y = (uv[:, 1] % 1.0) * height - 0.5
    x0 = np.floor(x).astype(np.int64)
    y0 = np.floor(y).astype(np.int64)
    fx = (x - x0)[:, None]
    fy = (y - y0)[:, None]
    x0m, x1m = x0 % width, (x0 + 1) % width
    y0m, y1m = y0 % height, (y0 + 1) % height
    top = image[y0m, x0m] * (1 - fx) + image[y0m, x1m] * fx
    bottom = image[y1m, x0m] * (1 - fx) + image[y1m, x1m] * fx
    return top * (1 - fy) + bottom * fy


def _count_islands(uv: np.ndarray, indices: np.ndarray) -> int:
    """Charts = connected components of triangles sharing a UV edge."""
    triangles = np.asarray(indices).reshape(-1, 3)
    parent = list(range(triangles.shape[0]))

    def find(node: int) -> int:
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    owner: dict[tuple[int, int], int] = {}
    for triangle_index, triangle in enumerate(triangles):
        corners = [int(c) for c in triangle]
        for a, b in ((corners[0], corners[1]), (corners[1], corners[2]), (corners[2], corners[0])):
            key = (min(a, b), max(a, b))
            other = owner.get(key)
            if other is None:
                owner[key] = triangle_index
            else:
                root_a, root_b = find(other), find(triangle_index)
                if root_a != root_b:
                    parent[root_b] = root_a
    return len({find(i) for i in range(triangles.shape[0])})


# ---------------------------------------------------------------------------
# Atlas GLB writer
# ---------------------------------------------------------------------------


@dataclass
class _Input:
    """One glTF primitive, merged-unwrapped and split back for writing."""

    mesh_index: int
    primitive_index: int
    material_index: int
    arrays: dict[str, np.ndarray]
    transform: np.ndarray
    # Filled by `_attach_unwrap`: triangle list + the merged new-UV arrays.
    new_indices: np.ndarray | None = None
    new_positions: np.ndarray | None = None
    new_uv: np.ndarray | None = None
    new_normals: np.ndarray | None = None
    new_tangents: np.ndarray | None = None
    new_joints: np.ndarray | None = None
    new_weights: np.ndarray | None = None
    new_extra_uv: dict[int, np.ndarray] | None = None

    @property
    def original_positions(self) -> np.ndarray:
        return self.arrays["positions"]

    @property
    def original_indices(self) -> np.ndarray:
        return self.arrays["indices"]

    @property
    def original_uv(self) -> np.ndarray:
        return self.arrays["original_uv"]


def _collect_inputs(glb: _Glb) -> list[_Input]:
    """Every primitive that can carry the new unwrap (one entry per primitive)."""
    collected: list[_Input] = []
    for mesh_index, mesh in enumerate(glb.document.get("meshes") or []):
        for primitive_index, primitive in enumerate(mesh.get("primitives") or []):
            material_index = int(primitive.get("material") or 0)
            arrays = _primitive_arrays(glb, primitive)
            if arrays is None:
                continue
            tex_coord, transform = _texture_transform(glb.document, material_index)
            original_uv = arrays.get(f"TEXCOORD_{tex_coord}")
            if original_uv is None:
                original_uv = arrays.get("TEXCOORD_0")
            if original_uv is None:
                continue
            arrays["original_uv"] = original_uv
            collected.append(
                _Input(
                    mesh_index=mesh_index,
                    primitive_index=primitive_index,
                    material_index=material_index,
                    arrays=arrays,
                    transform=transform,
                )
            )
    return collected


_MERGED_ATTRIBUTES = (
    "NORMAL",
    "TANGENT",
    "JOINTS_0",
    "WEIGHTS_0",
    "TEXCOORD_1",
    "TEXCOORD_2",
    "TEXCOORD_3",
)


def _merge_attributes(
    items: list[_Input], vmap: np.ndarray, merged_vertices: int
) -> dict[str, np.ndarray]:
    """Concatenates the per-primitive attributes of one material.

    The unwrap is done on the MERGED vertices, so every attribute has to be
    re-indexed through the same ``vmapping``. A material that uses a primitive
    without (say) JOINTS_0 gets zero-filled values there; that primitive keeps
    no JOINTS_0 in the output.
    """
    merged: dict[str, np.ndarray] = {}
    for name in _MERGED_ATTRIBUTES:
        present = [item for item in items if name in item.arrays]
        if not present:
            continue
        template = present[0].arrays[name]
        buffer = np.zeros((merged_vertices, template.shape[1]), dtype=template.dtype)
        cursor = 0
        for item in items:
            value = item.arrays.get(name)
            count = int(item.arrays["positions"].shape[0])
            if value is not None:
                buffer[cursor : cursor + count] = value
            cursor += count
        merged[name] = buffer[vmap]
    return merged


def _attach_unwrap(
    item: _Input,
    local_indices: np.ndarray,
    new_uv: np.ndarray,
    new_positions: np.ndarray,
    merged_attributes: dict[str, np.ndarray],
) -> None:
    """Compacts the merged unwrap to this primitive's own vertices."""
    unique = np.unique(local_indices)
    remap = np.full(int(unique.max()) + 1, -1, dtype=np.int64)
    remap[unique] = np.arange(unique.size)
    item.new_indices = remap[local_indices].astype(np.uint32)
    item.new_positions = new_positions[unique]
    item.new_uv = new_uv[unique]
    for name, attribute in (
        ("new_normals", "NORMAL"),
        ("new_tangents", "TANGENT"),
        ("new_joints", "JOINTS_0"),
        ("new_weights", "WEIGHTS_0"),
    ):
        value = merged_attributes.get(attribute)
        setattr(item, name, value[unique] if value is not None else None)
    item.new_extra_uv = {
        index: merged_attributes[f"TEXCOORD_{index}"][unique]
        for index in (1, 2, 3)
        if f"TEXCOORD_{index}" in merged_attributes and f"TEXCOORD_{index}" in item.arrays
    }


def _write_glb(
    glb: _Glb,
    output: Path,
    inputs: list[_Input],
    targets: list[AtlasTarget],
) -> None:
    """Writes the atlas GLB: new TEXCOORD_0, baked textures, matte materials."""
    document = json.loads(json.dumps(glb.document))
    binary = bytearray(glb.binary)
    document["bufferViews"] = list(document.get("bufferViews") or [])
    document["accessors"] = list(document.get("accessors") or [])
    document["images"] = list(document.get("images") or [])
    document["textures"] = list(document.get("textures") or [])
    document["samplers"] = list(document.get("samplers") or [])
    document["materials"] = list(document.get("materials") or [])

    def append_view(data: bytes, target: int | None = None) -> int:
        while len(binary) % 4:
            binary.append(0)
        view: dict[str, Any] = {
            "buffer": 0,
            "byteOffset": len(binary),
            "byteLength": len(data),
        }
        if target is not None:
            view["target"] = target
        document["bufferViews"].append(view)
        binary.extend(data)
        return len(document["bufferViews"]) - 1

    def append_accessor(array: np.ndarray, kind: str, gltf_type: int) -> int:
        component = {
            np.float32: 5126,
            np.uint16: 5123,
            np.uint32: 5125,
            np.uint8: 5121,
        }[array.dtype.type]
        view = append_view(array.tobytes(), gltf_type)
        accessor: dict[str, Any] = {
            "bufferView": view,
            "componentType": component,
            "count": int(array.shape[0]),
            "type": kind,
        }
        if component == 5126 and kind in ("VEC2", "VEC3"):
            accessor["min"] = [float(v) for v in array.min(axis=0)]
            accessor["max"] = [float(v) for v in array.max(axis=0)]
        document["accessors"].append(accessor)
        return len(document["accessors"]) - 1

    sampler = 0
    if not document["samplers"]:
        document["samplers"].append(
            {"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}
        )

    for target in targets:
        with Image.open(target.png_path) as image:
            buffer = BytesIO()
            image.convert("RGB").save(buffer, format="WEBP", quality=WEBP_QUALITY, method=4)
        payload = buffer.getvalue()
        # S3 keeps the lossless PNG; the GLB embeds WebP q90 (ADR 0010/0027).
        view = append_view(payload)
        document["images"].append({"bufferView": view, "mimeType": "image/webp"})
        document["textures"].append({"sampler": sampler, "source": len(document["images"]) - 1})

        material = document["materials"][target.material_index]
        pbr = material.setdefault("pbrMetallicRoughness", {})
        pbr["baseColorTexture"] = {"index": len(document["textures"]) - 1, "texCoord": 0}
        pbr.pop("metallicRoughnessTexture", None)
        pbr["metallicFactor"] = 0.0
        pbr["roughnessFactor"] = 1.0
        # The painted version is matte by decision (ADR 0010 поправка 6.5c-1):
        # normals/occlusion of the ORIGINAL texture do not map onto the new UVs.
        material.pop("normalTexture", None)
        material.pop("occlusionTexture", None)

    for item in inputs:
        mesh = document["meshes"][item.mesh_index]["primitives"][item.primitive_index]
        extra_uv = item.new_extra_uv or {}
        attributes: dict[str, int] = {}
        for name, array, kind in (
            ("POSITION", item.new_positions, "VEC3"),
            ("NORMAL", item.new_normals, "VEC3"),
            ("TANGENT", item.new_tangents, "VEC4"),
            ("TEXCOORD_0", item.new_uv, "VEC2"),
            ("TEXCOORD_1", extra_uv.get(1), "VEC2"),
            ("TEXCOORD_2", extra_uv.get(2), "VEC2"),
            ("TEXCOORD_3", extra_uv.get(3), "VEC2"),
            ("JOINTS_0", item.new_joints, "VEC4"),
            ("WEIGHTS_0", item.new_weights, "VEC4"),
        ):
            if array is None:
                continue
            attributes[name] = append_accessor(np.ascontiguousarray(array), kind, 34962)
        mesh["attributes"] = attributes
        mesh["indices"] = append_accessor(
            np.ascontiguousarray(item.new_indices, dtype=np.uint32), "SCALAR", 34963
        )

    while len(binary) % 4:
        binary.append(0)
    document["buffers"] = [{"byteLength": len(binary)}]

    json_bytes = json.dumps(document, separators=(",", ":")).encode("utf-8")
    while len(json_bytes) % 4:
        json_bytes += b" "

    total = 12 + 8 + len(json_bytes) + 8 + len(binary)
    with output.open("wb") as handle:
        handle.write(struct.pack("<III", 0x46546C67, 2, total))
        handle.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        handle.write(json_bytes)
        handle.write(struct.pack("<II", len(binary), 0x004E4942))
        handle.write(bytes(binary))
