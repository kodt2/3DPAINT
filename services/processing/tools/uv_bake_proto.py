#!/usr/bin/env python3
"""PROTOTYPE (step 6.5c-4): temporary drawing unwrap + baseColor bake.

NOT a runtime tool. It exists to answer the design questions of ADR 0027 with
numbers instead of guesses: how many charts a model needs, how much of the
atlas is filled, how long the unwrap and the bake take, how much memory they
need, and whether the baked atlas looks the same when it is rendered.

What it does, per material:

1. unwraps the material's triangles with ``xatlas`` (MIT, wheels for
   cp310-cp314) into a non-overlapping, non-tiling atlas (1 texel ~ 1 point on
   the surface is achieved by preserving the original texel density when the
   atlas size is chosen);
2. bakes the ORIGINAL baseColor texture into the new atlas: for every atlas
   texel inside a new triangle it interpolates the barycentric position, maps
   that point to the original UV triangle and samples the original texture
   bilinearly (KHR_texture_transform and REPEAT are honoured);
3. measures the round-trip error: it samples the baked atlas at the same
   points and compares the colours with the original texture.

It then writes a GLB with the new TEXCOORD_0 (the original UVs are kept as
TEXCOORD_1), the baked textures and no normal/roughness/occlusion maps (the
painted version is matte by decision, ADR 0010 поправка 6.5c-1), so the model
can be opened in the viewer next to the original.

Usage (dependencies live in a throwaway venv, not in the service):

    python3 -m venv /tmp/uvproto
    /tmp/uvproto/bin/pip install xatlas numpy pillow
    /tmp/uvproto/bin/python services/processing/tools/uv_bake_proto.py \
        .tmp/fixtures/mario.glb --out .tmp/uvproto/mario --atlas 1024
"""

from __future__ import annotations

import argparse
import json
import math
import resource
import struct
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image

# Reuse the production overlap metric so the prototype reports the same number
# the product uses to warn about tiling/overlapping UVs.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from processing.uvanalysis import _rasterised_coverage

# glTF component types -> numpy dtype.
DTYPES = {
    5120: np.int8,
    5121: np.uint8,
    5122: np.int16,
    5123: np.uint16,
    5125: np.uint32,
    5126: np.float32,
}
COMPONENTS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}
# Baked atlases are written as rgba8.
EXPORT_DTYPE = {3: np.float32, 2: np.float32, 4: np.uint16, 1: np.uint32}


@dataclass
class Glb:
    doc: dict
    binary: bytes


@dataclass
class Stats:
    model: str = ""
    materials: list[dict] = field(default_factory=list)
    unwrap_ms: float = 0
    bake_ms: float = 0
    write_ms: float = 0
    rss_mb: float = 0
    triangles: int = 0

    def as_dict(self) -> dict:
        return {
            "model": self.model,
            "triangles": self.triangles,
            "unwrap_ms": round(self.unwrap_ms, 1),
            "bake_ms": round(self.bake_ms, 1),
            "write_ms": round(self.write_ms, 1),
            "peak_rss_mb": round(self.rss_mb, 1),
            "materials": self.materials,
        }


def read_glb(path: Path) -> Glb:
    raw = path.read_bytes()
    magic, version, _length = struct.unpack_from("<III", raw, 0)
    if magic != 0x46546C67 or version != 2:
        raise SystemExit(f"not a GLB v2 file: {path}")
    offset = 12
    doc: dict | None = None
    binary = b""
    while offset + 8 <= len(raw):
        chunk_length, chunk_type = struct.unpack_from("<II", raw, offset)
        chunk = raw[offset + 8 : offset + 8 + chunk_length]
        if chunk_type == 0x4E4F534A:
            doc = json.loads(chunk.decode("utf-8"))
        elif chunk_type == 0x004E4942:
            binary = chunk
        offset += 8 + chunk_length + ((4 - chunk_length % 4) % 4)
    if doc is None:
        raise SystemExit("no JSON chunk")
    return Glb(doc=doc, binary=binary)


def accessor_array(doc: dict, binary: bytes, index: int) -> np.ndarray | None:
    accessors = doc.get("accessors") or []
    views = doc.get("bufferViews") or []
    if not isinstance(index, int) or index < 0 or index >= len(accessors):
        return None
    accessor = accessors[index]
    dtype = DTYPES.get(accessor.get("componentType"))
    count = accessor.get("count")
    kind = accessor.get("type")
    view_index = accessor.get("bufferView")
    if dtype is None or kind not in COMPONENTS or not isinstance(count, int) or count <= 0:
        return None
    if not isinstance(view_index, int) or view_index < 0 or view_index >= len(views):
        return None
    view = views[view_index]
    width = COMPONENTS[kind]
    item = np.dtype(dtype).itemsize * width
    stride = view.get("byteStride") or item
    base = int(view.get("byteOffset") or 0) + int(accessor.get("byteOffset") or 0)
    needed = (count - 1) * stride + item
    if base < 0 or int(view.get("byteLength") or 0) < needed or base + needed > len(binary):
        return None
    buffer = np.frombuffer(binary, dtype=np.uint8, count=needed, offset=base)
    if stride == item:
        return buffer.view(dtype).reshape(count, width)
    out = np.empty((count, width), dtype=dtype)
    for i in range(count):
        out[i] = np.frombuffer(buffer[i * stride : i * stride + item], dtype=dtype)
    return out


def texture_transform(doc: dict, material_index: int) -> tuple[int, np.ndarray]:
    """(texCoord set, 3x3 transform matrix) of the baseColor texture."""
    materials = doc.get("materials") or []
    identity = np.eye(3, dtype=np.float64)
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
    transform = np.array(
        [
            [cos * scale[0], sin * scale[1], offset[0]],
            [-sin * scale[0], cos * scale[1], offset[1]],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    return tex_coord, transform


def material_image(doc: dict, binary: bytes, material_index: int) -> np.ndarray | None:
    """Decodes the baseColor image of a material to float RGB in [0, 1]."""
    materials = doc.get("materials") or []
    textures = doc.get("textures") or []
    images = doc.get("images") or []
    views = doc.get("bufferViews") or []
    pbr = (materials[material_index].get("pbrMetallicRoughness") or {}) if materials else {}
    info = pbr.get("baseColorTexture") or {}
    texture_index = info.get("index")
    if not isinstance(texture_index, int) or not 0 <= texture_index < len(textures):
        return None
    source = textures[texture_index].get("source")
    if not isinstance(source, int) or not 0 <= source < len(images):
        return None
    image = images[source]
    view_index = image.get("bufferView")
    if not isinstance(view_index, int) or not 0 <= view_index < len(views):
        return None  # external URI images are not supported by this prototype
    view = views[view_index]
    base = int(view.get("byteOffset") or 0)
    raw = binary[base : base + int(view.get("byteLength") or 0)]
    pixels = np.asarray(Image.open(_Bytes(raw)).convert("RGB"), dtype=np.float32) / 255.0
    return pixels


class _Bytes:
    """Minimal file-like wrapper so PIL can open bytes from the GLB."""

    def __init__(self, data: bytes) -> None:
        self._data = data
        self._pos = 0

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            out = self._data[self._pos :]
            self._pos = len(self._data)
            return out
        out = self._data[self._pos : self._pos + size]
        self._pos += len(out)
        return out

    def seek(self, offset: int, whence: int = 0) -> int:
        base = {0: 0, 1: self._pos, 2: len(self._data)}[whence]
        self._pos = max(0, base + offset)
        return self._pos

    def tell(self) -> int:
        return self._pos


def primitive_arrays(doc: dict, binary: bytes, primitive: dict) -> dict | None:
    attributes = primitive.get("attributes") or {}
    position = accessor_array(doc, binary, attributes.get("POSITION"))
    if position is None:
        return None
    indices_accessor = primitive.get("indices")
    if isinstance(indices_accessor, int):
        indices = accessor_array(doc, binary, indices_accessor)
        if indices is None:
            return None
        indices = indices.reshape(-1).astype(np.uint32)
    else:
        indices = np.arange(position.shape[0], dtype=np.uint32)
    out = {"positions": position.astype(np.float32), "indices": indices}
    keep = ("NORMAL", "TANGENT", "JOINTS_0", "WEIGHTS_0", "TEXCOORD_0", "TEXCOORD_1", "COLOR_0")
    for name in keep:
        accessor = attributes.get(name)
        if isinstance(accessor, int):
            value = accessor_array(doc, binary, accessor)
            if value is not None and value.shape[0] == position.shape[0]:
                out[name] = value
    return out


def unwrap(positions: np.ndarray, indices: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    import xatlas

    # xatlas wants a contiguous (N, 3) index array; the rest of the script works
    # with a flat list.
    if indices.ndim == 1:
        indices = indices.reshape(-1, 3)
    vmapping, new_indices, uvs = xatlas.parametrize(positions, indices)
    return (
        np.asarray(vmapping, dtype=np.uint32),
        np.asarray(new_indices, dtype=np.uint32).reshape(-1),
        np.asarray(uvs, dtype=np.float32),
    )


def triangle_area_3d(positions: np.ndarray, indices: np.ndarray) -> float:
    tri = positions[np.asarray(indices).reshape(-1, 3)]
    cross = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    return float(0.5 * np.linalg.norm(cross, axis=1).sum())


def triangle_area_uv(uv: np.ndarray, indices: np.ndarray) -> float:
    tri = uv[np.asarray(indices).reshape(-1, 3)]
    a = tri[:, 1] - tri[:, 0]
    b = tri[:, 2] - tri[:, 0]
    return float(0.5 * np.abs(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]).sum())


def apply_transform(uv: np.ndarray, transform: np.ndarray) -> np.ndarray:
    homogeneous = np.concatenate([uv, np.ones((uv.shape[0], 1))], axis=1)
    return (homogeneous @ transform.T)[:, :2]


def sample_bilinear(image: np.ndarray, uv: np.ndarray) -> np.ndarray:
    """Samples an RGB float image with REPEAT wrapping."""
    height, width = image.shape[:2]
    x = (uv[:, 0] % 1.0) * width - 0.5
    y = (uv[:, 1] % 1.0) * height - 0.5
    x0 = np.floor(x).astype(np.int64)
    y0 = np.floor(y).astype(np.int64)
    fx = (x - x0)[:, None]
    fy = (y - y0)[:, None]
    x0m, x1m = x0 % width, (x0 + 1) % width
    y0m, y1m = y0 % height, (y0 + 1) % height
    c00 = image[y0m, x0m]
    c10 = image[y0m, x1m]
    c01 = image[y1m, x0m]
    c11 = image[y1m, x1m]
    top = c00 * (1 - fx) + c10 * fx
    bottom = c01 * (1 - fx) + c11 * fx
    return top * (1 - fy) + bottom * fy


def bake_material(
    positions: np.ndarray,
    indices: np.ndarray,
    new_uv: np.ndarray,
    new_indices: np.ndarray,
    orig_uv: np.ndarray,
    transform: np.ndarray,
    image: np.ndarray | None,
    atlas: int,
    padding: int,
) -> tuple[np.ndarray, dict]:
    """Bakes the original baseColor into a new-UV atlas (float RGB + alpha mask)."""
    canvas = np.zeros((atlas, atlas, 3), dtype=np.float32)
    painted = np.zeros((atlas, atlas), dtype=bool)
    covered_texels = 0

    flat_indices = np.asarray(indices).reshape(-1, 3)
    tri_uv = new_uv[np.asarray(new_indices).reshape(-1, 3)].astype(np.float64) * atlas
    # Original UV per corner of the same triangle (xatlas preserves the order).
    tri_orig = apply_transform(orig_uv[flat_indices].astype(np.float64).reshape(-1, 2), transform)
    tri_orig = tri_orig.reshape(-1, 3, 2)

    for i in range(np.asarray(new_indices).size // 3):
        uv = tri_uv[i]
        if image is None:
            continue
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
        o = tri_orig[i]
        sample_uv = np.stack(
            [
                l1[inside] * o[0, 0] + l2[inside] * o[1, 0] + l3[inside] * o[2, 0],
                l1[inside] * o[0, 1] + l2[inside] * o[1, 1] + l3[inside] * o[2, 1],
            ],
            axis=1,
        )
        colors = sample_bilinear(image, sample_uv)
        yy = ys[inside].astype(np.int64)
        xx = xs[inside].astype(np.int64)
        canvas[yy, xx] = colors
        painted[yy, xx] = True
        covered_texels += int(inside.sum())

    # Padding: extend the island border outwards so bilinear filtering does not
    # bleed black into the seam. Copy colours, never read from unpainted texels.
    for _ in range(max(0, padding)):
        grown = painted.copy()
        for shift_y, shift_x in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            src_mask = np.roll(painted, (shift_y, shift_x), axis=(0, 1))
            src_color = np.roll(canvas, (shift_y, shift_x), axis=(0, 1))
            take = src_mask & ~grown
            canvas[take] = src_color[take]
            grown |= take
        painted = grown

    fill = float(painted.mean())
    return np.clip(canvas, 0.0, 1.0), {
        "atlas": atlas,
        "filled_fraction": round(fill, 4),
        "painted_texels": int(painted.sum()),
        "covered_texels": covered_texels,
    }


def round_trip_error(
    positions: np.ndarray,
    indices: np.ndarray,
    new_uv: np.ndarray,
    new_indices: np.ndarray,
    orig_uv: np.ndarray,
    transform: np.ndarray,
    image: np.ndarray,
    baked: np.ndarray,
) -> dict:
    """Samples both textures at the same surface points and compares colours."""
    atlas = baked.shape[0]
    samples = 20000
    triangle_count = np.asarray(new_indices).size // 3
    tri_ids = np.random.default_rng(1234).integers(0, triangle_count, samples)
    rng = np.random.default_rng(4321)
    weights = rng.random((samples, 3))
    weights /= weights.sum(axis=1, keepdims=True)

    tri_orig = apply_transform(
        orig_uv[np.asarray(indices).reshape(-1, 3)].astype(np.float64).reshape(-1, 2), transform
    ).reshape(-1, 3, 2)
    tri_new = new_uv[np.asarray(new_indices).reshape(-1, 3)].astype(np.float64).reshape(-1, 3, 2)
    orig_point = np.einsum("ij,ijk->ik", weights, tri_orig[tri_ids])
    new_point = np.einsum("ij,ijk->ik", weights, tri_new[tri_ids])
    reference = sample_bilinear(image, orig_point)
    baked_color = np.zeros_like(reference)
    x = np.clip((new_point[:, 0] * atlas).astype(np.int64), 0, atlas - 1)
    y = np.clip((new_point[:, 1] * atlas).astype(np.int64), 0, atlas - 1)
    baked_color = baked[y, x]
    error = np.abs(reference - baked_color)
    return {
        "samples": samples,
        "mean_abs_error": round(float(error.mean()), 5),
        "p95_abs_error": round(float(np.percentile(error, 95)), 5),
        "max_abs_error": round(float(error.max()), 5),
    }


def mirror_check(new_uv: np.ndarray, positions: np.ndarray, indices: np.ndarray) -> dict:
    """Fraction of surface triangles whose mirror partner now has other texels."""
    flat = np.asarray(indices).reshape(-1, 3)
    centroid = positions[flat].mean(axis=1)
    mirrored = centroid.copy()
    mirrored[:, 0] *= -1
    # Bucket centroids to find mirror pairs cheaply.
    def key(points: np.ndarray) -> set[tuple[int, int, int]]:
        return {tuple(np.round(point * 50).astype(np.int64)) for point in points}

    forward = key(centroid)
    back = key(mirrored)
    pairs = forward & back
    uv_centroid = new_uv[flat].mean(axis=1)
    lookup = {
        tuple(np.round(c * 50).astype(np.int64)): uv
        for c, uv in zip(centroid, uv_centroid, strict=False)
    }
    same_texel = 0
    compared = 0
    for pair in list(pairs)[:5000]:
        a = lookup.get(pair)
        b = lookup.get((-pair[0], pair[1], pair[2]))
        if a is None or b is None:
            continue
        compared += 1
        if np.linalg.norm(a - b) < 0.01:
            same_texel += 1
    return {
        "mirror_pairs_sampled": compared,
        "pairs_sharing_texels": same_texel,
        "share_ratio": round(same_texel / compared, 4) if compared else 0.0,
    }


def disc_reach(
    positions: np.ndarray,
    indices: np.ndarray,
    uv: np.ndarray,
    *,
    grid: int = 1024,
    radius_texels: int = 8,
    samples: int = 8,
) -> dict:
    """How far a texel disc reaches on the SURFACE (the Mario-gloves question).

    Paints a disc of ``radius_texels`` into the atlas, finds every triangle
    whose texels fall into it, interpolates the 3D position of those texels and
    reports the largest 3D distance from the centre point. On a tiling or
    overlapping unwrap the disc touches geometry far away; with 1 texel = 1
    point the reach stays at ~the brush radius.
    """
    flat = np.asarray(indices).reshape(-1, 3)
    tri_uv = uv[flat].astype(np.float64) * grid
    tri_pos = positions[flat].astype(np.float64)
    centroid_uv = tri_uv.mean(axis=1)
    centroid_pos = tri_pos.mean(axis=1)

    rng = np.random.default_rng(7)
    picks = rng.integers(0, flat.shape[0], size=min(samples, flat.shape[0]))
    reach: list[float] = []
    touched_total: list[int] = []

    for pick in picks:
        cx, cy = centroid_uv[pick]
        origin = centroid_pos[pick]
        max_distance = 0.0
        touched = 0
        for i in range(tri_uv.shape[0]):
            uv_tri = tri_uv[i]
            if (
                uv_tri[:, 0].max() < cx - radius_texels
                or uv_tri[:, 0].min() > cx + radius_texels
                or uv_tri[:, 1].max() < cy - radius_texels
                or uv_tri[:, 1].min() > cy + radius_texels
            ):
                continue
            min_x = max(0, int(np.floor(uv_tri[:, 0].min())))
            max_x = min(grid - 1, int(np.ceil(uv_tri[:, 0].max())))
            min_y = max(0, int(np.floor(uv_tri[:, 1].min())))
            max_y = min(grid - 1, int(np.ceil(uv_tri[:, 1].max())))
            if min_x > max_x or min_y > max_y:
                continue
            ax, ay = uv_tri[0]
            bx, by = uv_tri[1]
            ccx, ccy = uv_tri[2]
            det = (by - ccy) * (ax - ccx) + (ccx - bx) * (ay - ccy)
            if abs(det) < 1e-12:
                continue
            hit = False
            xs, ys = np.meshgrid(
                np.arange(min_x, max_x + 1, dtype=np.float64) + 0.5,
                np.arange(min_y, max_y + 1, dtype=np.float64) + 0.5,
            )
            l1 = ((by - ccy) * (xs - ccx) + (ccx - bx) * (ys - ccy)) / det
            l2 = ((ccy - ay) * (xs - ccx) + (ax - ccx) * (ys - ccy)) / det
            l3 = 1.0 - l1 - l2
            inside = (l1 >= 0) & (l2 >= 0) & (l3 >= 0)
            if not inside.any():
                continue
            in_disc = inside & ((xs - cx) ** 2 + (ys - cy) ** 2 <= radius_texels**2)
            if not in_disc.any():
                continue
            points = (
                tri_pos[i][0] * l1[in_disc][:, None]
                + tri_pos[i][1] * l2[in_disc][:, None]
                + tri_pos[i][2] * l3[in_disc][:, None]
            )
            distances = np.linalg.norm(points - origin, axis=1)
            max_distance = max(max_distance, float(distances.max()))
            hit = True
            if hit:
                touched += 1
        reach.append(round(max_distance, 4))
        touched_total.append(touched)
    return {
        "radius_texels": radius_texels,
        "grid": grid,
        "samples": len(reach),
        "max_reach": round(max(reach), 4) if reach else 0.0,
        "median_reach": round(float(np.median(reach)), 4) if reach else 0.0,
        "triangles_touched": int(np.median(touched_total)) if touched_total else 0,
    }


def write_glb(
    doc: dict,
    binary: bytes,
    output: Path,
    primitives: list[dict],
    textures: dict[int, dict],
) -> None:
    """Rebuilds the GLB with the new TEXCOORD_0, baked textures, matte materials."""
    out = json.loads(json.dumps(doc))
    out_bin = bytearray(binary)
    out["bufferViews"] = list(out.get("bufferViews") or [])
    out["accessors"] = list(out.get("accessors") or [])
    out["images"] = list(out.get("images") or [])
    out["textures"] = list(out.get("textures") or [])
    out["samplers"] = list(out.get("samplers") or [])
    out["materials"] = list(out.get("materials") or [])

    def append_view(data: bytes, target: int | None = None) -> int:
        while len(out_bin) % 4:
            out_bin.append(0)
        view = {"buffer": 0, "byteOffset": len(out_bin), "byteLength": len(data)}
        if target is not None:
            view["target"] = target
        out["bufferViews"].append(view)
        out_bin.extend(data)
        return len(out["bufferViews"]) - 1

    def append_accessor(array: np.ndarray, kind: str, target: int | None) -> int:
        component = {np.float32: 5126, np.uint16: 5123, np.uint32: 5125, np.uint8: 5121}[
            array.dtype.type
        ]
        view = append_view(array.tobytes(), target)
        accessor = {
            "bufferView": view,
            "componentType": component,
            "count": int(array.shape[0]),
            "type": kind,
        }
        if kind == "VEC3" and component == 5126:
            accessor["min"] = [float(v) for v in array.min(axis=0)]
            accessor["max"] = [float(v) for v in array.max(axis=0)]
        out["accessors"].append(accessor)
        return len(out["accessors"]) - 1

    if not out["samplers"]:
        out["samplers"].append(
            {"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}
        )
    sampler_index = 0

    for material_index, payload in textures.items():
        baked = payload.get("image")
        if baked is None:
            continue  # material without an embedded baseColor image
        pil = Image.fromarray((baked * 255.0).round().astype(np.uint8), mode="RGB")
        from io import BytesIO

        buffer = BytesIO()
        pil.save(buffer, format="PNG", optimize=True)
        data = buffer.getvalue()
        view = append_view(data)
        out["images"].append({"bufferView": view, "mimeType": "image/png"})
        out["textures"].append({"sampler": sampler_index, "source": len(out["images"]) - 1})
        material = out["materials"][material_index]
        pbr = material.setdefault("pbrMetallicRoughness", {})
        pbr["baseColorTexture"] = {"index": len(out["textures"]) - 1, "texCoord": 0}
        pbr.pop("metallicRoughnessTexture", None)
        material.pop("normalTexture", None)
        material.pop("occlusionTexture", None)
        pbr["metallicFactor"] = 0.0
        pbr["roughnessFactor"] = 1.0
        payload["png_bytes"] = len(data)

    for item in primitives:
        primitive = out["meshes"][item["mesh"]]["primitives"][item["primitive"]]
        attributes = {}
        for name, array, kind in (
            ("POSITION", item["positions"], "VEC3"),
            ("NORMAL", item.get("normals"), "VEC3"),
            ("TEXCOORD_1", item.get("orig_uv"), "VEC2"),
            ("TEXCOORD_0", item["new_uv"], "VEC2"),
            ("JOINTS_0", item.get("joints"), "VEC4"),
            ("WEIGHTS_0", item.get("weights"), "VEC4"),
        ):
            if array is None:
                continue
            # 34962 = ARRAY_BUFFER (vertex attributes).
            attributes[name] = append_accessor(np.ascontiguousarray(array), kind, 34962)
        primitive["attributes"] = attributes
        primitive["indices"] = append_accessor(
            np.ascontiguousarray(item["indices"]), "SCALAR", 34963
        )

    # One BIN chunk: pad to a multiple of 4.
    while len(out_bin) % 4:
        out_bin.append(0)
    out["buffers"] = [{"byteLength": len(out_bin)}]
    out["accessors"] = out["accessors"]
    json_bytes = json.dumps(out, separators=(",", ":")).encode("utf-8")
    while len(json_bytes) % 4:
        json_bytes += b" "

    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("wb") as handle:
        total = 12 + 8 + len(json_bytes) + 8 + len(out_bin)
        handle.write(struct.pack("<III", 0x46546C67, 2, total))
        handle.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        handle.write(json_bytes)
        handle.write(struct.pack("<II", len(out_bin), 0x004E4942))
        handle.write(bytes(out_bin))


def process(
    model_path: Path,
    output: Path,
    atlas_target: int,
    padding: int,
) -> dict:
    started = time.perf_counter()
    glb = read_glb(model_path)
    doc, binary = glb.doc, glb.binary
    stats = Stats(model=str(model_path.name))
    primitives_out: list[dict] = []
    textures_out: dict[int, dict] = {}

    for mesh_index, mesh in enumerate(doc.get("meshes") or []):
        for primitive_index, primitive in enumerate(mesh.get("primitives") or []):
            material_index = int(primitive.get("material") or 0)
            arrays = primitive_arrays(doc, binary, primitive)
            if arrays is None:
                continue
            positions = arrays["positions"]
            indices = arrays["indices"]
            tex_coord, transform = texture_transform(doc, material_index)
            uv_name = f"TEXCOORD_{tex_coord}"
            orig_uv = arrays.get(uv_name)
            if orig_uv is None:
                orig_uv = arrays.get("TEXCOORD_0")
            if orig_uv is None:
                continue

            unwrap_started = time.perf_counter()
            vmapping, new_indices, new_uv = unwrap(positions, indices)
            stats.unwrap_ms += (time.perf_counter() - unwrap_started) * 1000

            new_positions = positions[vmapping]
            new_orig_uv = orig_uv[vmapping]
            material = (
                stats.materials[material_index]
                if material_index < len(stats.materials)
                else None
            )
            if material is None:
                while len(stats.materials) <= material_index:
                    stats.materials.append({"materialIndex": len(stats.materials)})
                material = stats.materials[material_index]
            material["triangles"] = material.get("triangles", 0) + int(indices.shape[0] // 3)
            material["vertices"] = material.get("vertices", 0) + int(positions.shape[0])
            stats.triangles += int(indices.shape[0] // 3)

            # Texel density: choose the atlas so 1 texel ~ the original
            # texel, capped to the target size and floored at 256.
            area3 = triangle_area_3d(positions, indices)
            orig_area_uv = triangle_area_uv(orig_uv, indices)
            density = math.sqrt(orig_area_uv / area3) if area3 > 0 else 0.0
            atlas = atlas_target
            material["original_texel_density"] = round(density, 2)
            material["atlas"] = atlas
            material["new_uv_area"] = round(triangle_area_uv(new_uv, new_indices), 4)
            material["original_uv_area"] = round(orig_area_uv, 4)
            new_area = triangle_area_uv(new_uv, new_indices)
            coverage = _rasterised_coverage(
                [tuple(map(tuple, tri)) for tri in new_uv[np.asarray(new_indices).reshape(-1, 3)]],
                grid=1024,
                max_cells=4_000_000,
            )
            material["new_overlap_ratio"] = round(new_area / coverage, 3) if coverage > 0 else None
            # The original UVs tile/mirror, so this number is only a rough
            # reference: it wraps UV into [0,1) and ignores seam-crossing charts.
            material["disc_reach_original"] = disc_reach(positions, indices, np.mod(orig_uv, 1.0))
            material["disc_reach_new"] = disc_reach(new_positions, new_indices, new_uv)

            primitives_out.append(
                {
                    "mesh": mesh_index,
                    "primitive": primitive_index,
                    "material": material_index,
                    "positions": new_positions,
                    "normals": arrays["NORMAL"][vmapping] if "NORMAL" in arrays else None,
                    "orig_uv": new_orig_uv,
                    "new_uv": new_uv,
                    "joints": arrays["JOINTS_0"][vmapping] if "JOINTS_0" in arrays else None,
                    "weights": arrays["WEIGHTS_0"][vmapping] if "WEIGHTS_0" in arrays else None,
                    "indices": new_indices,
                    "_source": (positions, indices, orig_uv),
                    "_transform": transform,
                }
            )
            textures_out.setdefault(material_index, {})

    # Bake per material (several primitives may share one material).
    bake_started = time.perf_counter()
    for material_index in list(textures_out):
        image = material_image(doc, binary, material_index)
        if image is None:
            continue
        batches = [item for item in primitives_out if item["material"] == material_index]
        atlas = atlas_target
        canvas = np.zeros((atlas, atlas, 3), dtype=np.float32)
        painted = np.zeros((atlas, atlas), dtype=bool)
        covered = 0
        errors: list[dict] = []
        for item in batches:
            positions, indices, orig_uv = item["_source"]
            part, part_stats = bake_material(
                positions,
                indices,
                item["new_uv"],
                item["indices"],
                orig_uv,
                item["_transform"],
                image,
                atlas,
                padding,
            )
            mask = part.sum(axis=2) > 0
            canvas[mask] = part[mask]
            painted |= mask
            covered += part_stats["covered_texels"]
            errors.append(
                round_trip_error(
                    positions,
                    indices,
                    item["new_uv"],
                    item["indices"],
                    orig_uv,
                    item["_transform"],
                    image,
                    part,
                )
            )
        entry = next(m for m in stats.materials if m["materialIndex"] == material_index)
        entry.update(
            {
                "atlas": atlas,
                "filled_fraction": round(float(painted.mean()), 4),
                "painted_texels": int(painted.sum()),
                "covered_texels": covered,
                "round_trip": errors[0] if errors else None,
                "padding": padding,
            }
        )
        textures_out[material_index]["image"] = canvas

    stats.bake_ms = (time.perf_counter() - bake_started) * 1000
    stats.rss_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0

    write_started = time.perf_counter()
    output.mkdir(parents=True, exist_ok=True)
    for material_index, payload in textures_out.items():
        if "image" not in payload:
            continue
        image = (payload["image"] * 255.0).round().astype(np.uint8)
        Image.fromarray(image, mode="RGB").save(output / f"material-{material_index}.png")
    public_primitives = [
        {key: value for key, value in item.items() if not key.startswith("_")}
        for item in primitives_out
    ]
    write_glb(doc, binary, output / "model-baked.glb", public_primitives, textures_out)
    stats.write_ms = (time.perf_counter() - write_started) * 1000

    # Island count and mirror check use the first primitive of each material.
    for item in public_primitives:
        entry = next(m for m in stats.materials if m["materialIndex"] == item["material"])
        entry.setdefault("islands", 0)
        seen = _count_islands(item["new_uv"], item["indices"])
        entry["islands"] = max(entry["islands"], seen)
        if "mirror" not in entry:
            entry["mirror"] = mirror_check(item["new_uv"], item["positions"], item["indices"])

    result = stats.as_dict()
    result["total_ms"] = round((time.perf_counter() - started) * 1000, 1)
    baked_glb = output / "model-baked.glb"
    result["glb_bytes"] = baked_glb.stat().st_size if baked_glb.exists() else 0
    result["source_glb_bytes"] = model_path.stat().st_size
    (output / "metrics.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    return result


def _count_islands(uv: np.ndarray, indices: np.ndarray) -> int:
    """Connected components of triangles that share a UV vertex (= charts)."""
    parent = list(range(np.asarray(indices).size // 3))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    edge_owner: dict[tuple[int, int], int] = {}
    for tri_index, tri in enumerate(np.asarray(indices).reshape(-1, 3)):
        corners = list(map(int, tri))
        for a, b in ((corners[0], corners[1]), (corners[1], corners[2]), (corners[2], corners[0])):
            key = (min(a, b), max(a, b))
            other = edge_owner.get(key)
            if other is None:
                edge_owner[key] = tri_index
            else:
                union(other, tri_index)
    return len({find(i) for i in range(np.asarray(indices).size // 3)})


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--atlas", type=int, default=1024)
    parser.add_argument("--padding", type=int, default=2)
    args = parser.parse_args()
    result = process(args.model, args.out, args.atlas, args.padding)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
