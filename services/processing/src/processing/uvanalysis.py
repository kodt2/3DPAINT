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

Step 6.5e — the ratio is measured on the WHOLE model by default. Sampling was
not just imprecise, it was biased low: the covered-cell denominator shrinks much
slower than the summed area when only part of the overlapping triangles take
part, so a 20 000-triangle cap read Spider-Man as 2.487 while the exact value is
5.615 (the AS-IS scaling, which divided by the sampling factor on a *different*
grid, read 6.323). Measured on real fixtures at 1024² (ADR 0010, поправка 6.5e):

    exact (195 498 tri)            5.615     7.2 s   137 MB
    sample 100 000 per primitive   5.615     7.1 s
    sample  50 000 per primitive   5.531    -1.5 %
    sample  20 000 per primitive   2.487   -56 %
    stratified 20 000 (proportional) 1.316 -77 %
    AS-IS (scaled, per-primitive area) 6.323 +12.6 % (different sample, 1024²)

``max_triangles`` is therefore a MODEL-wide budget, split between primitives in
proportion to their triangle counts, and the default (300 000) sits above every
model we have seen, so the reported number is exact. Above the budget the value
is a lower bound (the UI text stays deliberately soft for that reason).

The cell budget follows the grid (``4 * grid * grid`` by default, step
6.5c-3c): a fixed 4M budget used to trigger the early return on the 1024² grid
and inflate the ratio of Spider-Man (10.1 instead of 6.32), while the same
model read 6.32 on 256² and 512². Measured after the fix: helmet 1.250,
Mario 1.261, Spider-Man 6.323 on 256/512/1024 (2048² reproduces the same
values, 15 s for Spider-Man — the worker uses 1024²).
"""

from __future__ import annotations

import math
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
    level: str  # "none" | "symmetric" | "strong"
    vertex_count: int
    triangle_count: int
    sampled_triangles: int
    materials: int


def analyse_glb(
    path: Path,
    *,
    tiled_threshold: float = 0.05,
    overlap_threshold: float = 2.0,
    strong_overlap_threshold: float = 5.0,
    max_triangles: int = 300_000,
    grid: int = 1024,
    max_cells: int = 0,
) -> UvReport:
    """Computes the UV report of a GLB (never raises on odd but readable data).

    Step 6.5c-3 analyses each material on the UV set it actually samples
    (`baseColorTexture.texCoord`) and with its `KHR_texture_transform` applied,
    then aggregates: the model reports the strongest overlap and the largest
    share of out-of-range UVs, because one tiled material is enough to make a
    stroke repeat.

    Thresholds (decision 2026-12-14): `uvOutOfRange > 0.05` → "повторяющаяся
    развёртка"; `uvOverlapRatio > 2` → "возможна симметричная покраска";
    `> 5` → "сильное перекрытие". Measured baselines: helmet 0.194 / 1.35,
    Mario 0.884 / 1.94, Spider-Man 0.293 / 57.
    """
    json_doc, bin_chunk, _ = _read_glb(path)

    accessors = _list(json_doc, "accessors")
    views = _list(json_doc, "bufferViews")
    meshes = _list(json_doc, "meshes")

    # materialIndex -> (texCoord set, transform), read from the glTF JSON.
    material_uv = _material_uv_sets(json_doc)

    worst_out = 0.0
    worst_ratio = 0.0
    total_vertices = 0
    total_triangles = 0
    total_sampled = 0
    analysed_materials: set[int] = set()

    # Step 6.5e: the sampling budget is model-wide, so primitives do not each
    # get the same allowance (a 50k-triangle costume and a 200-triangle trim
    # are not equally interesting). Counts come from the accessors, so the
    # pre-pass reads no buffer data.
    flat_primitives = [
        primitive
        for mesh in meshes
        if isinstance(mesh, dict) and isinstance(mesh.get("primitives"), list)
        for primitive in mesh["primitives"]
        if isinstance(primitive, dict) and isinstance(primitive.get("attributes"), dict)
    ]
    primitive_triangles = [
        _accessor_triangle_count(primitive, accessors) for primitive in flat_primitives
    ]
    allowances = _sample_allowances(primitive_triangles, max_triangles)

    for primitive, allowance in zip(flat_primitives, allowances, strict=True):
        attributes = primitive.get("attributes")
        if not isinstance(attributes, dict):
            continue

        material_index = primitive.get("material")
        material_index = material_index if isinstance(material_index, int) else -1
        tex_coord, transform = material_uv.get(material_index, (0, None))
        uv = _accessor_vec2(
            attributes.get(f"TEXCOORD_{tex_coord}", attributes.get("TEXCOORD_0")),
            accessors,
            views,
            bin_chunk,
        )
        if not uv:
            continue

        uv = _apply_transform(uv, transform)
        analysed_materials.add(material_index)

        total_vertices += len(uv)
        out_of_range = sum(
            1 for u, v in uv if u < -1e-6 or u > 1 + 1e-6 or v < -1e-6 or v > 1 + 1e-6
        )
        worst_out = max(worst_out, out_of_range / len(uv))

        # Overlap is measured on the WRAPPED UVs: the sampler repeats a
        # tiling unwrap, so "the same texel is used twice" is exactly what
        # the GPU does. Without wrapping, the out-of-grid part of a tiled
        # model would be clipped away and the ratio would explode (Mario
        # measured 449558:1 before this).
        uv = [(u - math.floor(u), v - math.floor(v)) for u, v in uv]

        indices = _accessor_indices(primitive.get("indices"), accessors, views, bin_chunk)
        if not indices:
            indices = list(range(len(uv)))
        triangles: list[
            tuple[tuple[float, float], tuple[float, float], tuple[float, float]]
        ] = []
        for i in range(0, len(indices) - 2, 3):
            a, b, c = indices[i], indices[i + 1], indices[i + 2]
            if a >= len(uv) or b >= len(uv) or c >= len(uv):
                continue
            triangles.append((uv[a], uv[b], uv[c]))

        sampled = _sample(triangles, allowance)
        area_sum = sum(abs(_signed_area(*tri)) for tri in sampled)
        coverage = _rasterised_coverage(
            sampled,
            grid=grid,
            max_cells=max_cells if max_cells > 0 else max(2_000_000, grid * grid * 4),
        )
        if coverage > 0 and sampled:
            # Area and coverage come from the SAME subset — never scale the
            # area up to the whole primitive (that is what turned Spider-Man
            # into 6.323). Both the unscaled and the scaled variants were
            # measured in ADR 0010 (поправка 6.5e); with the model-sized
            # budget the distinction disappears on real models because the
            # sample IS the whole model.
            worst_ratio = max(worst_ratio, area_sum / coverage)
        total_triangles += len(triangles)
        total_sampled += len(sampled)

    level = _level(worst_ratio, overlap_threshold, strong_overlap_threshold)
    return UvReport(
        out_of_range=round(worst_out, 4),
        overlap_ratio=round(worst_ratio, 3),
        tiled=worst_out >= tiled_threshold,
        overlap=level != "none",
        level=level,
        vertex_count=total_vertices,
        triangle_count=total_triangles,
        sampled_triangles=total_sampled,
        materials=len(analysed_materials),
    )


def _level(ratio: float, symmetric: float, strong: float) -> str:
    if ratio >= strong:
        return "strong"
    if ratio >= symmetric:
        return "symmetric"
    return "none"


def _material_uv_sets(
    doc: dict[str, Any],
) -> dict[int, tuple[int, tuple[float, float, float, float, float] | None]]:
    """materialIndex -> (texCoord set, KHR_texture_transform as a flat tuple).

    The transform is flattened to (offsetU, offsetV, rotation, scaleU, scaleV)
    so applying it is a few multiplications per vertex.
    """
    out: dict[int, tuple[int, tuple[float, float, float, float, float] | None]] = {}
    materials = doc.get("materials")
    if not isinstance(materials, list):
        return out
    for index, material in enumerate(materials):
        if not isinstance(material, dict):
            continue
        pbr = material.get("pbrMetallicRoughness")
        info = pbr.get("baseColorTexture") if isinstance(pbr, dict) else None
        tex_coord = 0
        transform = None
        if isinstance(info, dict):
            if isinstance(info.get("texCoord"), int):
                tex_coord = info["texCoord"]
            extensions = info.get("extensions")
            raw = extensions.get("KHR_texture_transform") if isinstance(extensions, dict) else None
            if isinstance(raw, dict):
                offset = raw.get("offset") if isinstance(raw.get("offset"), list) else [0, 0]
                scale = raw.get("scale") if isinstance(raw.get("scale"), list) else [1, 1]
                raw_rotation = raw.get("rotation")
                rotation = raw_rotation if isinstance(raw_rotation, (int, float)) else 0
                transform = (
                    float(offset[0]),
                    float(offset[1]),
                    float(rotation),
                    float(scale[0]),
                    float(scale[1]),
                )
        out[index] = (tex_coord, transform)
    return out


def _apply_transform(
    uv: list[tuple[float, float]],
    transform: tuple[float, float, float, float, float] | None,
) -> list[tuple[float, float]]:
    """KHR_texture_transform before measuring: uv' = offset + R(scale * uv)."""
    if transform is None:
        return uv
    offset_u, offset_v, rotation, scale_u, scale_v = transform
    cos = math.cos(rotation)
    sin = math.sin(rotation)
    out: list[tuple[float, float]] = []
    for u, v in uv:
        su = u * scale_u
        sv = v * scale_v
        out.append((cos * su + sin * sv + offset_u, -sin * su + cos * sv + offset_v))
    return out


def _list(doc: dict[str, Any], key: str) -> list[Any]:
    value = doc.get(key)
    return value if isinstance(value, list) else []


def _sample_allowances(counts: list[int], budget: int) -> list[int]:
    """Triangle budget per primitive: exact while the model fits, proportional after.

    Exact is the default on purpose (ADR 0010, поправка 6.5e): a sampled subset
    of overlapping triangles under-counts the covered cells, so the ratio reads
    LOW, not merely noisy.
    """
    total = sum(counts)
    if total <= budget:
        return list(counts)
    return [max(1, round(budget * count / total)) if count else 0 for count in counts]


def _accessor_triangle_count(primitive: dict[str, Any], accessors: list[Any]) -> int:
    """Triangle count of a primitive from accessor metadata only (no data read)."""
    indices = primitive.get("indices")
    count = None
    if isinstance(indices, int) and 0 <= indices < len(accessors):
        candidate = accessors[indices]
        if isinstance(candidate, dict) and isinstance(candidate.get("count"), int):
            count = candidate["count"]
    if count is None:
        attributes = primitive.get("attributes")
        attributes = attributes if isinstance(attributes, dict) else {}
        uv_accessor = attributes.get("TEXCOORD_0")
        if isinstance(uv_accessor, int) and 0 <= uv_accessor < len(accessors):
            candidate = accessors[uv_accessor]
            if isinstance(candidate, dict) and isinstance(candidate.get("count"), int):
                count = candidate["count"]
    if count is None:
        return 0
    return max(0, count // 3)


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

    Cell-centre sampling with a barycentric test. Each triangle is scanned
    row by row over the x-span of the triangle at that row (not over the whole
    bounding box), so the work is proportional to the covered area plus one
    span per row — a long thin triangle no longer burns the budget on empty
    cells, which is what made the 1024 grid read a *higher* overlap ratio than
    the 512 grid (the old budget check returned early and under-counted the
    denominator).

    ``max_cells`` remains as a hard safety net for hostile input: if it is hit,
    the covered fraction is measured on what was scanned so far, and the caller
    is told nothing else, so the worst case is a biased ratio on a malicious
    file, never an unbounded loop.
    """
    covered: set[int] = set()
    cells = 0

    def span_crossings(
        x0: float,
        y0: float,
        x1: float,
        y1: float,
        py: float,
    ) -> float | None:
        low, high = (y0, y1) if y0 <= y1 else (y1, y0)
        if py < low or py >= high:
            return None
        return x0 + (py - y0) * (x1 - x0) / (y1 - y0)

    for a, b, c in triangles:
        ax, ay = a[0] * grid, a[1] * grid
        bx, by = b[0] * grid, b[1] * grid
        cx, cy = c[0] * grid, c[1] * grid
        det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
        if abs(det) < 1e-12:
            continue  # degenerate in UV space: no area, no coverage

        min_y = max(0, int(min(ay, by, cy) - 0.5))
        max_y = min(grid - 1, int(max(ay, by, cy) + 0.5))
        for y in range(min_y, max_y + 1):
            py = y + 0.5
            hits: list[float] = []
            for x0, y0, x1, y1 in ((ax, ay, bx, by), (bx, by, cx, cy), (cx, cy, ax, ay)):
                crossing = span_crossings(x0, y0, x1, y1, py)
                if crossing is not None:
                    hits.append(crossing)
            if len(hits) < 2:
                continue  # the row misses the triangle (or touches one vertex)
            lo = max(0, math.ceil(min(hits) - 0.5))
            hi = min(grid - 1, math.floor(max(hits) - 0.5))
            for x in range(lo, hi + 1):
                cells += 1
                if cells > max_cells:
                    return len(covered) / (grid * grid)
                px = x + 0.5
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
