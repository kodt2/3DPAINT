"""UV unwrap analysis (step 6.5c-3, ADR 0010 поправка 6.5c-3).

Why this exists: on Mario and Spider-Man a painted stroke appeared in several
places at once. The brush was fine — those models use TILING UVs (values outside
[0,1]) and overlapping/mirrored islands (two parts sharing the same texels), and
a texture is shared by all of them by definition. That is a property of the
model, so the product warns instead of pretending the stroke is broken.

Two numbers and two flags, computed from the GLB itself with the standard
library only (no third-party glTF code on untrusted input):

* ``uv_out_of_range`` — share of vertices whose UV is outside [0,1] (tiling,
  mirrored repeats);
* ``uv_overlap_ratio`` — sum of triangle areas in UV space divided by the area
  the same triangles actually cover when rasterised into a grid. 1.0 means every
  texel is used once; 2.0 means the average texel is painted by two triangles.

Both are capped in work: at most ``max_triangles`` triangles (sampled
deterministically by stride, never randomly) and at most ``max_cells`` rasterised
cells. So the answer for a 150k-triangle model is stable between runs and the
worker cannot be stalled by a hostile file.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .texture import _read_glb

#: glTF component types -> (struct code, size in bytes).
_COMPONENTS: dict[int, tuple[str, int]] = {
    5120: ("b", 1),
    5121: ("B", 1),
    5122: ("h", 2),
    5123: ("H", 2),
    5125: ("I", 4),
    5126: ("f", 4),
}

#: Type -> number of components.
_TYPES: dict[str, int] = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


@dataclass(frozen=True)
class UvReport:
    """Analysis of one GLB."""

    out_of_range: float
    overlap_ratio: float
    tiled: bool
    overlap: bool
    vertex_count: int
    triangle_count: int
    sampled_triangles: int


def analyse_glb(
    path: Path,
    *,
    tiled_threshold: float = 0.05,
    overlap_threshold: float = 1.25,
    max_triangles: int = 20_000,
    grid: int = 1024,
    max_cells: int = 4_000_000,
) -> UvReport:
    """Computes the UV report of a GLB (never raises on odd but readable data)."""
    json_doc, bin_chunk, _ = _read_glb(path)

    accessors = _list(json_doc, "accessors")
    views = _list(json_doc, "bufferViews")
    meshes = _list(json_doc, "meshes")

    total_vertices = 0
    out_of_range = 0
    area_sum = 0.0
    triangles: list[tuple[tuple[float, float], tuple[float, float], tuple[float, float]]] = []

    for mesh in meshes:
        if not isinstance(mesh, dict):
            continue
        primitives = mesh.get("primitives")
        if not isinstance(primitives, list):
            continue
        for primitive in primitives:
            if not isinstance(primitive, dict):
                continue
            attributes = primitive.get("attributes")
            if not isinstance(attributes, dict):
                continue
            uv = None
            for key in sorted(attributes):
                if key.startswith("TEXCOORD_"):
                    uv = _accessor_vec2(attributes[key], accessors, views, bin_chunk)
                    # TEXCOORD_0 is the common case; any other set is analysed
                    # only when there is no TEXCOORD_0 (sorted(): TEXCOORD_0 first).
                    if uv:
                        break
            if not uv:
                continue

            total_vertices += len(uv)
            for u, v in uv:
                if u < -1e-6 or u > 1 + 1e-6 or v < -1e-6 or v > 1 + 1e-6:
                    out_of_range += 1

            indices = _accessor_indices(primitive.get("indices"), accessors, views, bin_chunk)
            if not indices:
                indices = list(range(len(uv)))
            for i in range(0, len(indices) - 2, 3):
                a, b, c = indices[i], indices[i + 1], indices[i + 2]
                if a >= len(uv) or b >= len(uv) or c >= len(uv):
                    continue
                triangles.append((uv[a], uv[b], uv[c]))

    sampled = _sample(triangles, max_triangles)
    for tri in sampled:
        area_sum += abs(_signed_area(*tri))

    coverage = _rasterised_coverage(sampled, grid=grid, max_cells=max_cells)
    # Coverage is measured on the sampled set, so the ratio must be compared
    # against the same set (areas are additive; the sampling is uniform).
    scale = len(sampled) / len(triangles) if triangles else 0.0
    total_area = area_sum / scale if scale else 0.0
    ratio = total_area / coverage if coverage > 0 else 0.0

    out_share = (out_of_range / total_vertices) if total_vertices else 0.0
    return UvReport(
        out_of_range=round(out_share, 4),
        overlap_ratio=round(ratio, 3),
        tiled=out_share >= tiled_threshold,
        overlap=ratio >= overlap_threshold,
        vertex_count=total_vertices,
        triangle_count=len(triangles),
        sampled_triangles=len(sampled),
    )


def _list(doc: dict[str, Any], key: str) -> list[Any]:
    value = doc.get(key)
    return value if isinstance(value, list) else []


def _sample(
    triangles: list[tuple[tuple[float, float], tuple[float, float], tuple[float, float]]],
    max_triangles: int,
) -> list[tuple[tuple[float, float], tuple[float, float], tuple[float, float]]]:
    """Deterministic stride sampling (same input -> same sample, no RNG)."""
    if len(triangles) <= max_triangles:
        return triangles
    stride = len(triangles) / max_triangles
    return [triangles[int(i * stride)] for i in range(max_triangles)]


def _signed_area(
    a: tuple[float, float], b: tuple[float, float], c: tuple[float, float]
) -> float:
    return 0.5 * ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]))


def _rasterised_coverage(
    triangles: list[tuple[tuple[float, float], tuple[float, float], tuple[float, float]]],
    *,
    grid: int,
    max_cells: int,
) -> float:
    """Area covered by the triangles in UV space, at ``grid`` resolution.

    Cell-centre sampling with a barycentric test: exact enough to separate
    "1 texel = 1 surface point" from "two islands share the texels", and bounded
    by ``max_cells`` so a hostile model cannot make the worker loop forever.
    """
    covered: set[int] = set()
    cells = 0
    for a, b, c in triangles:
        ax, ay = a[0] * grid, a[1] * grid
        bx, by = b[0] * grid, b[1] * grid
        cx, cy = c[0] * grid, c[1] * grid
        min_x = max(0, int(min(ax, bx, cx)))
        max_x = min(grid - 1, int(max(ax, bx, cx)) + 1)
        min_y = max(0, int(min(ay, by, cy)))
        max_y = min(grid - 1, int(max(ay, by, cy)) + 1)
        det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
        if abs(det) < 1e-12:
            continue  # degenerate in UV space: no area, no coverage
        for y in range(min_y, max_y + 1):
            for x in range(min_x, max_x + 1):
                cells += 1
                if cells > max_cells:
                    return len(covered) / (grid * grid)
                px, py = x + 0.5, y + 0.5
                l1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / det
                l2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / det
                l3 = 1.0 - l1 - l2
                if l1 >= -1e-9 and l2 >= -1e-9 and l3 >= -1e-9:
                    covered.add(y * grid + x)
    return len(covered) / (grid * grid)


def _accessor_vec2(
    index: Any,
    accessors: list[Any],
    views: list[Any],
    bin_chunk: bytes,
) -> list[tuple[float, float]]:
    values = _accessor_values(index, accessors, views, bin_chunk, expected=2)
    return [(float(v[0]), float(v[1])) for v in values]


def _accessor_indices(
    index: Any,
    accessors: list[Any],
    views: list[Any],
    bin_chunk: bytes,
) -> list[int]:
    values = _accessor_values(index, accessors, views, bin_chunk, expected=1)
    return [int(v[0]) for v in values]


def _accessor_values(
    index: Any,
    accessors: list[Any],
    views: list[Any],
    bin_chunk: bytes,
    *,
    expected: int,
) -> list[tuple[float, ...]]:
    """Reads an accessor into tuples; returns [] on anything unexpected."""
    if not isinstance(index, int) or index < 0 or index >= len(accessors):
        return []
    accessor = accessors[index]
    if not isinstance(accessor, dict):
        return []
    component = accessor.get("componentType")
    kind = accessor.get("type")
    count = accessor.get("count")
    view_index = accessor.get("bufferView")
    if component not in _COMPONENTS or kind not in _TYPES or not isinstance(count, int):
        return []
    if not isinstance(view_index, int) or view_index < 0 or view_index >= len(views):
        return []
    if _TYPES[kind] < expected or count <= 0 or count > 5_000_000:
        return []
    view = views[view_index]
    if not isinstance(view, dict):
        return []

    code, size = _COMPONENTS[component]
    components = _TYPES[kind]
    stride = view.get("byteStride") or (components * size)
    base = int(view.get("byteOffset") or 0) + int(accessor.get("byteOffset") or 0)
    view_length = int(view.get("byteLength") or 0)
    needed = (count - 1) * int(stride) + components * size
    if base < 0 or view_length < needed or base + needed > len(bin_chunk):
        return []

    out: list[tuple[float, ...]] = []
    unpack = struct.Struct("<" + code * components).unpack_from
    for i in range(count):
        offset = base + i * int(stride)
        try:
            values = unpack(bin_chunk, offset)
        except struct.error:  # pragma: no cover - guarded by the length check
            return []
        out.append(values)
    return out
