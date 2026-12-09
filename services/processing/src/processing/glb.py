"""Strict, untrusted-input GLB header + JSON parser and limit validator (step 6.2).

Designed by measurement (ADR 0024): a dedicated stdlib parser over the GLB
container header + JSON chunk uses ~10 MiB on a 500k-triangle model in ~7 ms
(vs 21-26 MiB in pygltflib/trimesh) and enforces structural security limits
*before* any geometry or texture buffer is handed to the renderer.
"""

from __future__ import annotations

import json
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any

GLB_MAGIC = b"glTF"
GLB_VERSION = 2
GLB_HEADER_SIZE = 12
CHUNK_JSON = 0x4E4F534A
CHUNK_BIN = 0x004E4942

# Synced with frontend/src/features/viewer/decoder-requirements.ts (three 0.187.0).
SUPPORTED_GLTF_EXTENSIONS: frozenset[str] = frozenset(
    {
        "KHR_draco_mesh_compression",
        "EXT_meshopt_compression",
        "KHR_texture_basisu",
        "EXT_materials_bump",
        "EXT_mesh_gpu_instancing",
        "EXT_texture_avif",
        "EXT_texture_webp",
        "KHR_binary_glTF",
        "KHR_lights_punctual",
        "KHR_materials_anisotropy",
        "KHR_materials_clearcoat",
        "KHR_materials_diffuse_roughness",
        "KHR_materials_dispersion",
        "KHR_materials_emissive_strength",
        "KHR_materials_ior",
        "KHR_materials_iridescence",
        "KHR_materials_sheen",
        "KHR_materials_specular",
        "KHR_materials_transmission",
        "KHR_materials_unlit",
        "KHR_materials_volume",
        "KHR_meshopt_compression",
        "KHR_mesh_quantization",
        "KHR_texture_transform",
    }
)

COMPRESSION_EXTENSIONS: frozenset[str] = frozenset(
    {
        "KHR_draco_mesh_compression",
        "EXT_meshopt_compression",
        "KHR_meshopt_compression",
    }
)

_PNG_SIG = b"\x89PNG\r\n\x1a\n"
_WEBP_RIFF = b"RIFF"
_JPEG_SOF_MARKERS = frozenset(
    {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
)


class GlbValidationError(Exception):
    """Validation failure mapped directly to a ModelProcessingFailed code."""

    def __init__(self, code: str, reason: str) -> None:
        super().__init__(reason)
        self.code = code
        self.reason = reason


@dataclass(frozen=True, slots=True)
class GlbLimits:
    max_file_bytes: int = 268_435_456
    max_json_bytes: int = 16_777_216
    max_vertices: int = 2_000_000
    max_triangles: int = 2_000_000
    max_meshes: int = 1_000
    max_materials: int = 1_000
    max_textures: int = 256
    max_texture_bytes: int = 33_554_432
    max_texture_dimension: int = 4096
    max_node_depth: int = 128
    allow_compressed: bool = True


@dataclass(frozen=True, slots=True)
class GlbStats:
    vertex_count: int
    face_count: int
    bounding_box: dict[str, list[float]]
    has_uv: bool
    mesh_count: int
    material_count: int
    texture_count: int


def _image_dimensions(blob: bytes) -> tuple[int, int] | None:
    """Read PNG, JPEG or WebP pixel dimensions from header bytes without decoding."""
    if len(blob) >= 24 and blob[:8] == _PNG_SIG and blob[12:16] == b"IHDR":
        w, h = struct.unpack_from(">II", blob, 16)
        return w, h
    if len(blob) >= 4 and blob[:2] == b"\xff\xd8":
        i = 2
        while i + 4 < len(blob):
            if blob[i] != 0xFF:
                i += 1
                continue
            marker = blob[i + 1]
            if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
                i += 2
                continue
            if i + 4 > len(blob):
                break
            seg_len = struct.unpack_from(">H", blob, i + 2)[0]
            if seg_len < 2 or i + 2 + seg_len > len(blob):
                break
            if marker in _JPEG_SOF_MARKERS:
                if i + 9 <= len(blob):
                    h, w = struct.unpack_from(">HH", blob, i + 5)
                    return w, h
                break
            i += 2 + seg_len
    if len(blob) >= 30 and blob[:4] == _WEBP_RIFF and blob[8:12] == b"WEBP":
        chunk = blob[12:16]
        if chunk == b"VP8X" and len(blob) >= 30:
            w = 1 + int.from_bytes(blob[24:27], "little")
            h = 1 + int.from_bytes(blob[27:30], "little")
            return w, h
        if chunk == b"VP8 " and len(blob) >= 30:
            w = struct.unpack_from("<H", blob, 26)[0] & 0x3FFF
            h = struct.unpack_from("<H", blob, 28)[0] & 0x3FFF
            return w, h
        if chunk == b"VP8L" and len(blob) >= 25:
            bits = struct.unpack_from("<I", blob, 21)[0]
            w = (bits & 0x3FFF) + 1
            h = ((bits >> 14) & 0x3FFF) + 1
            return w, h
    return None


def _max_scene_depth(nodes: list[Any], scenes: list[Any]) -> int:
    if not nodes:
        return 0
    roots: list[int] = []
    if scenes:
        for sc in scenes:
            if isinstance(sc, dict) and isinstance(sc.get("nodes"), list):
                roots.extend(n for n in sc["nodes"] if isinstance(n, int))
    if not roots:
        roots = list(range(len(nodes)))

    max_depth = 0
    for root in roots:
        stack: list[tuple[int, int]] = [(root, 1)]
        visiting: set[int] = set()
        while stack:
            idx, depth = stack.pop()
            if idx < 0 or idx >= len(nodes):
                raise GlbValidationError("corrupt", "Некорректный индекс узла сцены в GLB.")
            if idx in visiting:
                raise GlbValidationError("corrupt", "Циклический граф узлов в GLB.")
            if depth > max_depth:
                max_depth = depth
            if depth > 4096:
                return depth
            node = nodes[idx]
            if not isinstance(node, dict):
                raise GlbValidationError("corrupt", "Некорректный узел сцены в GLB.")
            children = node.get("children")
            if isinstance(children, list) and children:
                visiting.add(idx)
                for c in children:
                    if not isinstance(c, int):
                        raise GlbValidationError(
                            "corrupt", "Некорректный индекс дочернего узла в GLB."
                        )
                    stack.append((c, depth + 1))
    return max_depth


def parse_and_validate_glb(path: Path, limits: GlbLimits) -> GlbStats:
    """Validate GLB container, security invariants, limits, and extract statistics."""
    file_size = path.stat().st_size
    if file_size > limits.max_file_bytes:
        raise GlbValidationError(
            "limits_exceeded",
            f"Размер файла ({file_size} байт) превышает лимит ({limits.max_file_bytes} байт).",
        )
    if file_size < GLB_HEADER_SIZE + 8:
        raise GlbValidationError("not_glb", "Файл слишком мал и не является корректным GLB.")

    with path.open("rb") as fh:
        header = fh.read(GLB_HEADER_SIZE)
        if header[:4] != GLB_MAGIC:
            raise GlbValidationError("not_glb", "Файл не является GLB: неверная сигнатура glTF.")
        version, total_length = struct.unpack_from("<II", header, 4)
        if version != GLB_VERSION:
            raise GlbValidationError(
                "not_glb", f"Неподдерживаемая версия GLB ({version}); ожидается GLB 2.0."
            )
        if total_length != file_size or total_length < GLB_HEADER_SIZE + 8:
            raise GlbValidationError(
                "corrupt",
                "Повреждённый заголовок GLB: длина контейнера не совпадает с размером файла.",
            )

        chunk0_hdr = fh.read(8)
        if len(chunk0_hdr) < 8:
            raise GlbValidationError("corrupt", "Повреждённый GLB: отсутствует JSON-чанк.")
        json_len, json_type = struct.unpack_from("<II", chunk0_hdr, 0)
        if json_type != CHUNK_JSON:
            raise GlbValidationError("corrupt", "Первый чанк GLB должен содержать JSON.")
        if json_len > limits.max_json_bytes:
            raise GlbValidationError(
                "limits_exceeded",
                f"JSON-чанк GLB ({json_len} байт) превышает лимит ({limits.max_json_bytes} байт).",
            )
        if GLB_HEADER_SIZE + 8 + json_len > total_length:
            raise GlbValidationError(
                "corrupt", "Повреждённый JSON-чанк GLB: выход за границы файла."
            )

        json_bytes = fh.read(json_len)
        if len(json_bytes) != json_len:
            raise GlbValidationError(
                "corrupt", "Повреждённый JSON-чанк GLB: неожиданное окончание файла."
            )

        bin_offset = GLB_HEADER_SIZE + 8 + json_len
        bin_len = 0
        bin_file_offset = 0
        if bin_offset < total_length:
            if bin_offset + 8 > total_length:
                raise GlbValidationError("corrupt", "Повреждённый BIN-чанк GLB.")
            bin_hdr = fh.read(8)
            bin_len, bin_type = struct.unpack_from("<II", bin_hdr, 0)
            if bin_type != CHUNK_BIN:
                raise GlbValidationError("corrupt", "Второй чанк GLB имеет недопустимый тип.")
            if bin_offset + 8 + bin_len > total_length:
                raise GlbValidationError("corrupt", "BIN-чанк GLB выходит за границы файла.")
            bin_file_offset = bin_offset + 8

        try:
            gltf = json.loads(json_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise GlbValidationError("corrupt", f"Повреждённый JSON в GLB: {exc}") from exc

        if not isinstance(gltf, dict):
            raise GlbValidationError("corrupt", "Корневой JSON в GLB должен быть объектом.")

        # Security: disallow external/data URI in buffers or images (embedded BIN only).
        buffers = gltf.get("buffers") or []
        if not isinstance(buffers, list):
            raise GlbValidationError("corrupt", "Некорректный список буферов в GLB.")
        for buf in buffers:
            if not isinstance(buf, dict):
                raise GlbValidationError("corrupt", "Некорректное описание буфера в GLB.")
            if "uri" in buf:
                raise GlbValidationError(
                    "corrupt",
                    "Внешние и data-URI буферы в GLB запрещены; используйте встроенный BIN-чанк.",
                )

        images = gltf.get("images") or []
        if not isinstance(images, list):
            raise GlbValidationError("corrupt", "Некорректный список изображений в GLB.")
        if len(images) > limits.max_textures:
            raise GlbValidationError(
                "limits_exceeded",
                f"Число изображений ({len(images)}) превышает лимит ({limits.max_textures}).",
            )
        for img in images:
            if not isinstance(img, dict):
                raise GlbValidationError("corrupt", "Некорректное описание изображения в GLB.")
            if "uri" in img:
                raise GlbValidationError(
                    "corrupt", "Внешние URI в текстурах GLB запрещены из соображений безопасности."
                )

        # Extensions: check required & compression.
        ext_required = gltf.get("extensionsRequired") or []
        ext_used = gltf.get("extensionsUsed") or []
        if not isinstance(ext_required, list) or not isinstance(ext_used, list):
            raise GlbValidationError("corrupt", "Некорректный список расширений в GLB.")
        for ext in ext_required:
            if not isinstance(ext, str):
                raise GlbValidationError("corrupt", "Некорректное имя расширения в GLB.")
            if ext in COMPRESSION_EXTENSIONS and not limits.allow_compressed:
                raise GlbValidationError(
                    "unsupported_compression",
                    f"Сжатие геометрии ({ext}) не поддерживается текущим обработчиком.",
                )
            if ext not in SUPPORTED_GLTF_EXTENSIONS:
                raise GlbValidationError(
                    "unsupported_extension",
                    f"Модель требует неподдерживаемое расширение glTF: {ext}.",
                )

        # Limits on structural counts and node depth.
        meshes = gltf.get("meshes") or []
        materials = gltf.get("materials") or []
        textures = gltf.get("textures") or []
        nodes = gltf.get("nodes") or []
        scenes = gltf.get("scenes") or []
        accessors = gltf.get("accessors") or []
        buffer_views = gltf.get("bufferViews") or []
        sections = (meshes, materials, textures, nodes, scenes, accessors, buffer_views)
        if not all(isinstance(x, list) for x in sections):
            raise GlbValidationError("corrupt", "Некорректная структура разделов glTF.")

        if len(meshes) > limits.max_meshes:
            raise GlbValidationError(
                "limits_exceeded",
                f"Число мешей ({len(meshes)}) превышает лимит ({limits.max_meshes}).",
            )
        if len(materials) > limits.max_materials:
            raise GlbValidationError(
                "limits_exceeded",
                f"Число материалов ({len(materials)}) превышает лимит ({limits.max_materials}).",
            )
        if len(textures) > limits.max_textures:
            raise GlbValidationError(
                "limits_exceeded",
                f"Число текстур ({len(textures)}) превышает лимит ({limits.max_textures}).",
            )

        depth = _max_scene_depth(nodes, scenes)
        if depth > limits.max_node_depth:
            raise GlbValidationError(
                "limits_exceeded",
                f"Глубина дерева узлов ({depth}) превышает лимит ({limits.max_node_depth}).",
            )

        # Validate embedded texture sizes and pixel dimensions before loading in GPU/WebGL.
        for idx, img in enumerate(images):
            bv_idx = img.get("bufferView")
            if bv_idx is None:
                raise GlbValidationError(
                    "corrupt", f"Изображение #{idx} не ссылается на bufferView."
                )
            if not isinstance(bv_idx, int) or bv_idx < 0 or bv_idx >= len(buffer_views):
                raise GlbValidationError(
                    "corrupt", f"Некорректный индекс bufferView в изображении #{idx}."
                )
            bv = buffer_views[bv_idx]
            byte_offset = int(bv.get("byteOffset", 0))
            byte_length = int(bv.get("byteLength", 0))
            if byte_offset < 0 or byte_length <= 0 or byte_offset + byte_length > bin_len:
                raise GlbValidationError(
                    "corrupt", f"Буфер изображения #{idx} выходит за пределы BIN-чанка."
                )
            if byte_length > limits.max_texture_bytes:
                raise GlbValidationError(
                    "limits_exceeded",
                    f"Размер текстуры ({byte_length} байт) превышает лимит "
                    f"({limits.max_texture_bytes} байт).",
                )
            fh.seek(bin_file_offset + byte_offset)
            head = fh.read(min(byte_length, 65536))
            dims = _image_dimensions(head)
            if dims is not None:
                w, h = dims
                if w > limits.max_texture_dimension or h > limits.max_texture_dimension:
                    raise GlbValidationError(
                        "limits_exceeded",
                        f"Разрешение текстуры ({w}x{h}) превышает лимит "
                        f"({limits.max_texture_dimension}px).",
                    )

    # Geometry statistics + hasUv across all meshes/primitives.
    vertex_count = 0
    face_count = 0
    has_uv = False
    bmin = [float("inf"), float("inf"), float("inf")]
    bmax = [float("-inf"), float("-inf"), float("-inf")]

    for mesh in meshes:
        if not isinstance(mesh, dict):
            raise GlbValidationError("corrupt", "Некорректный меш в GLB.")
        primitives = mesh.get("primitives") or []
        if not isinstance(primitives, list):
            raise GlbValidationError("corrupt", "Некорректный список примитивов в GLB.")
        for prim in primitives:
            if not isinstance(prim, dict):
                raise GlbValidationError("corrupt", "Некорректный примитив в GLB.")
            attrs = prim.get("attributes") or {}
            if not isinstance(attrs, dict):
                raise GlbValidationError("corrupt", "Некорректные атрибуты примитива в GLB.")
            if "TEXCOORD_0" in attrs or "TEXCOORD_1" in attrs:
                has_uv = True
            pos_idx = attrs.get("POSITION")
            if pos_idx is not None:
                if not isinstance(pos_idx, int) or pos_idx < 0 or pos_idx >= len(accessors):
                    raise GlbValidationError("corrupt", "Некорректный индекс POSITION accessor.")
                acc = accessors[pos_idx]
                count = int(acc.get("count", 0))
                if count < 0:
                    raise GlbValidationError("corrupt", "Отрицательное число вершин в GLB.")
                vertex_count += count
                if vertex_count > limits.max_vertices:
                    raise GlbValidationError(
                        "limits_exceeded",
                        f"Число вершин ({vertex_count}) превышает лимит ({limits.max_vertices}).",
                    )
                acc_min = acc.get("min")
                acc_max = acc.get("max")
                if (
                    isinstance(acc_min, list)
                    and len(acc_min) == 3
                    and isinstance(acc_max, list)
                    and len(acc_max) == 3
                ):
                    for axis in range(3):
                        lo = float(acc_min[axis])
                        hi = float(acc_max[axis])
                        if lo < bmin[axis]:
                            bmin[axis] = lo
                        if hi > bmax[axis]:
                            bmax[axis] = hi

            indices_idx = prim.get("indices")
            mode = int(prim.get("mode", 4))
            if indices_idx is not None:
                if (
                    not isinstance(indices_idx, int)
                    or indices_idx < 0
                    or indices_idx >= len(accessors)
                ):
                    raise GlbValidationError("corrupt", "Некорректный индекс indices accessor.")
                icount = int(accessors[indices_idx].get("count", 0))
            elif pos_idx is not None:
                icount = int(accessors[pos_idx].get("count", 0))
            else:
                icount = 0

            if mode == 4:  # TRIANGLES
                tris = icount // 3
            elif mode in (5, 6):  # TRIANGLE_STRIP / TRIANGLE_FAN
                tris = max(0, icount - 2)
            else:
                tris = 0
            face_count += tris
            if face_count > limits.max_triangles:
                raise GlbValidationError(
                    "limits_exceeded",
                    f"Число полигонов ({face_count}) превышает лимит ({limits.max_triangles}).",
                )

    if vertex_count == 0 or not meshes:
        raise GlbValidationError("corrupt", "Модель не содержит геометрии.")

    if bmin[0] == float("inf"):
        bmin = [0.0, 0.0, 0.0]
        bmax = [0.0, 0.0, 0.0]

    return GlbStats(
        vertex_count=vertex_count,
        face_count=face_count,
        bounding_box={"min": bmin, "max": bmax},
        has_uv=has_uv,
        mesh_count=len(meshes),
        material_count=len(materials),
        texture_count=len(textures),
    )
