/**
 * Spherical dab rasterisation (step 6.5c-3c, ADR 0010 amendment 6.5c-3c).
 *
 * The plain disc dab (`engine.dab`) paints every texel inside a UV circle. On
 * an atlas where two parts are neighbours in UV but far apart on the surface
 * (Mario's body and gloves, Spider-Man's stacked islands) a wide brush then
 * leaks onto the other part: the break rule of the stroke only looks at the
 * distance between consecutive hits, not at what the dab's circle touches.
 *
 * This module implements variant B from ADR 0010: take the triangles whose
 * world-space bounding box is within the brush sphere, rasterise them in UV
 * space and keep only the texels whose interpolated 3D position is inside the
 * sphere. Texels that belong to another island are simply not rasterised.
 */

import * as THREE from 'three';
import { INTERSECTED, NOT_INTERSECTED } from 'three-mesh-bvh';
import type { UvTransform } from './surface';
import type { Vec2, Vec3 } from './surface-stroke';
import { frozenGeometryOf, isFrozenMesh } from './bvh';
import { brushPerf } from './perf';

export interface TriangleSample {
  /** World-space vertices (skinning and the model matrix already applied). */
  p0: Vec3;
  p1: Vec3;
  p2: Vec3;
  /** Texel-space corners (u*width, v*height), unwrapped around the dab. */
  t0: Vec2;
  t1: Vec2;
  t2: Vec2;
}

export interface DabSamples {
  indices: Int32Array;
  coverages: Float32Array;
  count: number;
}

export const SURFACE_DAB_LIMITS = {
  /** Upper bound for one dab's texel list (grows on demand). */
  initialCapacity: 4096,
  /** Card(TEXCOORD) offsets accepted from glTF. */
  maxTexCoord: 3,
} as const;

export function createDabSamples(capacity: number = SURFACE_DAB_LIMITS.initialCapacity): DabSamples {
  return {
    indices: new Int32Array(capacity),
    coverages: new Float32Array(capacity),
    count: 0,
  };
}

function ensureCapacity(samples: DabSamples, needed: number): void {
  if (needed <= samples.indices.length) return;
  let capacity = samples.indices.length;
  while (capacity < needed) capacity *= 2;
  const indices = new Int32Array(capacity);
  indices.set(samples.indices);
  const coverages = new Float32Array(capacity);
  coverages.set(samples.coverages);
  samples.indices = indices;
  samples.coverages = coverages;
}


/**
 * Rasterises one spherical dab over the given triangles.
 *
 * For every texel centre inside a triangle the interpolated 3D position is
 * compared with the brush centre: texels farther than `worldRadius` are
 * skipped, which is exactly the "no spill onto another island" rule. Coverage
 * uses the same smoothstep falloff as the disc dab, measured on the 3D
 * distance so a stretched unwrap cannot make the brush elliptical.
 *
 * Step 6.5f: the cost of a dab grows with its AREA, and a large brush (128+ px)
 * put tens of milliseconds into a single frame. The inner loop is therefore
 * written for the hot path — per row it computes the x-span from the edge
 * crossings, then walks the row with INCREMENTAL barycentrics and an
 * incremental world position (no per-texel multiplies, no `Math.hypot`, no
 * allocation, no function call per texel). The accepted texel set is identical
 * to the straightforward implementation, which the unit tests keep as a
 * reference.
 */
export function rasteriseSphericalDab(
  triangles: TriangleSample[],
  options: {
    center: Vec3;
    worldRadius: number;
    hardness: number;
  },
  width: number,
  height: number,
  samples: DabSamples = createDabSamples(),
): DabSamples {
  samples.count = 0;
  const radius = Math.max(1e-6, options.worldRadius);
  const inner = radius * Math.min(1, Math.max(0, options.hardness));
  const span = Math.max(1e-6, radius - inner);
  const radiusSq = radius * radius;
  const innerSq = inner * inner;
  const invSpan = 1 / span;
  const { center } = options;
  const cx = center.x;
  const cy = center.y;
  const cz = center.z;

  /** Atlas periods that bring a triangle back into the canvas (REPEAT seams). */
  const periods = (min: number, max: number, size: number): number[] => {
    const out: number[] = [];
    for (const k of [-1, 0, 1]) {
      const shift = k * size;
      if (max + shift >= 0 && min + shift <= size - 1) out.push(shift);
    }
    return out;
  };

  const rasterise = (triangle: TriangleSample, shiftX: number, shiftY: number): void => {
    // Triangle corners in texel space (c0/c1/c2) and in world space (p0/p1/p2).
    const c0x = triangle.t0.x + shiftX;
    const c0y = triangle.t0.y + shiftY;
    const c1x = triangle.t1.x + shiftX;
    const c1y = triangle.t1.y + shiftY;
    const c2x = triangle.t2.x + shiftX;
    const c2y = triangle.t2.y + shiftY;

    const det = (c1y - c2y) * (c0x - c2x) + (c2x - c1x) * (c0y - c2y);
    if (Math.abs(det) < 1e-12) return;
    const invDet = 1 / det;

    const minX = Math.max(0, Math.floor(Math.min(c0x, c1x, c2x)) - 1);
    const maxX = Math.min(width - 1, Math.ceil(Math.max(c0x, c1x, c2x)) + 1);
    const minY = Math.max(0, Math.floor(Math.min(c0y, c1y, c2y)) - 1);
    const maxY = Math.min(height - 1, Math.ceil(Math.max(c0y, c1y, c2y)) + 1);
    if (minX > maxX || minY > maxY) return;

    // Same barycentrics as the reference, but with the gradients along +x
    // precomputed: l1 and l2 are affine in the pixel centre.
    const a1 = (c1y - c2y) * invDet;
    const b1 = (c2x - c1x) * invDet;
    const a2 = (c2y - c0y) * invDet;
    const b2 = (c0x - c2x) * invDet;

    // World position w = p2 + (p0 - p2) * l1 + (p1 - p2) * l2 — also affine.
    const e0x = triangle.p0.x - triangle.p2.x;
    const e0y = triangle.p0.y - triangle.p2.y;
    const e0z = triangle.p0.z - triangle.p2.z;
    const e1x = triangle.p1.x - triangle.p2.x;
    const e1y = triangle.p1.y - triangle.p2.y;
    const e1z = triangle.p1.z - triangle.p2.z;
    const dwx = e0x * a1 + e1x * a2;
    const dwy = e0y * a1 + e1y * a2;
    const dwz = e0z * a1 + e1z * a2;

    const edges = [
      [c0x, c0y, c1x, c1y],
      [c1x, c1y, c2x, c2y],
      [c2x, c2y, c0x, c0y],
    ] as const;

    for (let y = minY; y <= maxY; y += 1) {
      const rowY = y + 0.5;
      // Conservative x-span from the edge crossings at this row: the exact
      // barycentric accept test decides every pixel anyway, this only skips the
      // empty part of the bounding box (the big win for thin triangles).
      let spanMin = Number.POSITIVE_INFINITY;
      let spanMax = Number.NEGATIVE_INFINITY;
      for (const [ex0, ey0, ex1, ey1] of edges) {
        if ((ey0 <= rowY && ey1 >= rowY) || (ey1 <= rowY && ey0 >= rowY)) {
          if (Math.abs(ey1 - ey0) < 1e-12) {
            spanMin = Math.min(spanMin, ex0, ex1);
            spanMax = Math.max(spanMax, ex0, ex1);
          } else {
            const t = (rowY - ey0) / (ey1 - ey0);
            const x = ex0 + (ex1 - ex0) * t;
            spanMin = Math.min(spanMin, x);
            spanMax = Math.max(spanMax, x);
          }
        }
      }
      if (!Number.isFinite(spanMin)) continue;
      if (!Number.isFinite(spanMax)) continue;

      const startX = Math.max(minX, Math.ceil(spanMin - 0.5) - 1);
      const endX = Math.min(maxX, Math.floor(spanMax - 0.5) + 1);
      if (startX > endX) continue;

      // Worst case: every pixel of the span is accepted, so grow once per row.
      ensureCapacity(samples, samples.count + (endX - startX + 1));
      const indices = samples.indices;
      const coverages = samples.coverages;
      let count = samples.count;

      const dx0 = startX + 0.5 - c2x;
      const dy0 = rowY - c2y;
      let l1 = (a1 * dx0 + b1 * dy0);
      let l2 = (a2 * dx0 + b2 * dy0);
      let wx = triangle.p2.x + e0x * l1 + e1x * l2;
      let wy = triangle.p2.y + e0y * l1 + e1y * l2;
      let wz = triangle.p2.z + e0z * l1 + e1z * l2;
      const rowBase = y * width;

      for (let x = startX; x <= endX; x += 1) {
        if (l1 >= -1e-6 && l2 >= -1e-6 && l1 + l2 <= 1 + 1e-6) {
          const ddx = wx - cx;
          const ddy = wy - cy;
          const ddz = wz - cz;
          const distanceSq = ddx * ddx + ddy * ddy + ddz * ddz;
          if (distanceSq <= radiusSq) {
            let coverage = 1;
            if (distanceSq > innerSq) {
              const t = (radius - Math.sqrt(distanceSq)) * invSpan;
              coverage = t * t * (3 - 2 * t);
            }
            if (coverage > 0) {
              indices[count] = rowBase + x;
              coverages[count] = coverage;
              count += 1;
            }
          }
        }
        l1 += a1;
        l2 += a2;
        wx += dwx;
        wy += dwy;
        wz += dwz;
      }
      samples.count = count;
    }
  };

  for (const triangle of triangles) {
    const minU = Math.min(triangle.t0.x, triangle.t1.x, triangle.t2.x);
    const maxU = Math.max(triangle.t0.x, triangle.t1.x, triangle.t2.x);
    const minV = Math.min(triangle.t0.y, triangle.t1.y, triangle.t2.y);
    const maxV = Math.max(triangle.t0.y, triangle.t1.y, triangle.t2.y);
    for (const shiftX of periods(minU, maxU, width)) {
      for (const shiftY of periods(minV, maxV, height)) {
        rasterise(triangle, shiftX, shiftY);
      }
    }
  }

  return samples;
}

export interface TriangleGatherSource {
  mesh: THREE.Mesh;
  /** TEXCOORD set the material samples. */
  texCoord: number;
  uvTransform: UvTransform | null;
  width: number;
  height: number;
}

/**
 * Collects the triangles of `source.mesh` whose world-space bounds intersect
 * the brush sphere, up to a hard scan budget (a hostile mesh must not freeze
 * the page). UVs are unwrapped around `uvCenter` so tiling triangles do not
 * span the whole atlas.
 */
export function gatherTrianglesNear(
  source: TriangleGatherSource,
  center: Vec3,
  worldRadius: number,
  out: TriangleSample[],
  maxTriangles = 20000,
): number {
  const { mesh, texCoord, uvTransform, width, height } = source;
  // A skinned mesh accelerated over a frozen copy (step 6.5e) has its deformed
  // vertices THERE, not in the mesh's own (bind-pose) buffer — and its BVH, its
  // index and its UVs are all the clone's, so nothing is mixed.
  const frozen = frozenGeometryOf(mesh);
  const geometry = (frozen ?? mesh.geometry) as THREE.BufferGeometry;
  const position = geometry.getAttribute('position');
  if (!position) return 0;
  const uvAttribute =
    (texCoord > 0 ? geometry.getAttribute(`uv${texCoord}`) : geometry.getAttribute('uv')) ??
    geometry.getAttribute('uv');
  if (!uvAttribute) return 0;

  const index = geometry.index;
  const vertexCount = index ? index.count : position.count;
  const skinned = mesh as THREE.SkinnedMesh;
  // A frozen BVH (step 6.5e) already holds the deformed positions, so applying
  // the bone transform again would paint in the wrong place.
  const isSkinned = Boolean(skinned.isSkinnedMesh && !isFrozenMesh(mesh));
  const matrixWorld = mesh.matrixWorld;
  const radiusSq = worldRadius * worldRadius;
  // The BVH lives in the mesh's LOCAL space, the brush centre is in world space
  // (the previous code compared them directly, which only worked for meshes
  // whose transform was close to identity — a loaded glTF often scales or
  // rotates its meshes).
  const localCenter = new THREE.Vector3(center.x, center.y, center.z).applyMatrix4(
    new THREE.Matrix4().copy(matrixWorld).invert(),
  );
  const scale = new THREE.Vector3().setFromMatrixScale(matrixWorld);
  const minScale = Math.max(1e-6, Math.min(scale.x, scale.y, scale.z));
  const localRadiusSq = (worldRadius / minScale) ** 2;

  const worldPoint = (vertexIndex: number, target: THREE.Vector3): void => {
    target.fromBufferAttribute(position as THREE.BufferAttribute, vertexIndex);
    if (isSkinned) {
      skinned.applyBoneTransform(vertexIndex, target);
    }
    target.applyMatrix4(matrixWorld);
  };

  // Unwrap helper: pick the copy of `value` that is closest to the first
  // corner, moving it by exactly one atlas period. A quad that spans half of
  // the atlas must not be shifted; only a seam-crossing corner must be.
  const unwrap = (value: number, reference: number, period: number): number =>
    value + Math.round((reference - value) / period) * period;

  /** UV (with KHR_texture_transform + wrap) in fractional texel coordinates. */
  const texelPoint = (u: number, v: number): Vec2 => {
    let tu = u;
    let tv = v;
    if (uvTransform) {
      const su = u * uvTransform.scale[0];
      const sv = v * uvTransform.scale[1];
      const cos = Math.cos(uvTransform.rotation);
      const sin = Math.sin(uvTransform.rotation);
      tu = cos * su + sin * sv + uvTransform.offset[0];
      tv = -sin * su + cos * sv + uvTransform.offset[1];
    }
    const uu = tu - Math.floor(tu);
    const vv = tv - Math.floor(tv);
    return { x: uu * width, y: vv * height };
  };

  const p = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  let found = 0;
  let scanned = 0;

  const consider = (a: number, b: number, c: number): void => {
    scanned += 1;
    if (scanned > maxTriangles || found >= out.length + 4096) {
      return;
    }
    worldPoint(a, p[0]);
    worldPoint(b, p[1]);
    worldPoint(c, p[2]);

    // Cheap sphere/triangle-box rejection in world space.
    const minX = Math.min(p[0].x, p[1].x, p[2].x);
    const maxX = Math.max(p[0].x, p[1].x, p[2].x);
    const minY = Math.min(p[0].y, p[1].y, p[2].y);
    const maxY = Math.max(p[0].y, p[1].y, p[2].y);
    const minZ = Math.min(p[0].z, p[1].z, p[2].z);
    const maxZ = Math.max(p[0].z, p[1].z, p[2].z);
    const dx = Math.max(minX - center.x, 0, center.x - maxX);
    const dy = Math.max(minY - center.y, 0, center.y - maxY);
    const dz = Math.max(minZ - center.z, 0, center.z - maxZ);
    if (dx * dx + dy * dy + dz * dz > radiusSq) return;

    const t0 = texelPoint(uvAttribute.getX(a), uvAttribute.getY(a));
    const t1 = texelPoint(uvAttribute.getX(b), uvAttribute.getY(b));
    const t2 = texelPoint(uvAttribute.getX(c), uvAttribute.getY(c));

    // Unwrap around the first corner: neighbouring corners stay adjacent even
    // when the triangle crosses the seam of a REPEAT sampler.
    const corners: Vec2[] = [t0, t1, t2].map((t) => ({
      x: unwrap(t.x, t0.x, width),
      y: unwrap(t.y, t0.y, height),
    }));

    out.push({
      p0: { x: p[0].x, y: p[0].y, z: p[0].z },
      p1: { x: p[1].x, y: p[1].y, z: p[1].z },
      p2: { x: p[2].x, y: p[2].y, z: p[2].z },
      t0: corners[0],
      t1: corners[1],
      t2: corners[2],
    });
    found += 1;
  };

  const bvh = (
    geometry as unknown as {
      boundsTree?: {
        shapecast: (cb: unknown) => boolean;
        resolveTriangleIndex?: (index: number) => number;
      };
    }
  ).boundsTree;
  const resolveTriangle = (primitive: number): number =>
    bvh?.resolveTriangleIndex ? bvh.resolveTriangleIndex(primitive) : primitive;
  if (bvh && index) {
    brushPerf.count('gatherBvh');
    const box = new THREE.Box3();
    bvh.shapecast({
      intersectsBounds: (bounds: THREE.Box3) => {
        box.copy(bounds);
        const ddx = Math.max(box.min.x - localCenter.x, 0, localCenter.x - box.max.x);
        const ddy = Math.max(box.min.y - localCenter.y, 0, localCenter.y - box.max.y);
        const ddz = Math.max(box.min.z - localCenter.z, 0, localCenter.z - box.max.z);
        return ddx * ddx + ddy * ddy + ddz * ddz <= localRadiusSq
          ? INTERSECTED
          : NOT_INTERSECTED;
      },
      // `offset`/`count` are PRIMITIVE (triangle) indices into the BVH's own
      // ordering, which is the geometry's index order only for a direct build:
      // an indirect BVH (the default in three-mesh-bvh 0.10) permutes the
      // triangles, so `resolveTriangleIndex` is mandatory. Skipping it made
      // the spherical dab read triangles from everywhere else and silently fall
      // back to the UV disc (measured: 89 of 121 dabs on Mario).
      intersectsRange: (
        offset: number,
        count: number,
        _contained?: boolean,
        _depth?: number,
        _node?: number,
        leafBox?: THREE.Box3,
      ) => {
        if (scanned > maxTriangles) return true;
        if (leafBox) {
          // The traversal reports every leaf of an intersecting node; skip the
          // leaves that are completely outside the sphere (wide brushes).
          // The leaf box is in the same (local) space as the bounds test above.
          const ddx = Math.max(leafBox.min.x - localCenter.x, 0, localCenter.x - leafBox.max.x);
          const ddy = Math.max(leafBox.min.y - localCenter.y, 0, localCenter.y - leafBox.max.y);
          const ddz = Math.max(leafBox.min.z - localCenter.z, 0, localCenter.z - leafBox.max.z);
          if (ddx * ddx + ddy * ddy + ddz * ddz > localRadiusSq) return false;
        }
        for (let primitive = offset; primitive < offset + count; primitive += 1) {
          const i = resolveTriangle(primitive) * 3;
          consider(index.getX(i), index.getX(i + 1), index.getX(i + 2));
        }
        return false;
      },
    });
  } else {
    brushPerf.count('gatherScan');
    for (let i = 0; i + 2 < vertexCount; i += 3) {
      const a = index ? index.getX(i) : i;
      const b = index ? index.getX(i + 1) : i + 1;
      const c = index ? index.getX(i + 2) : i + 2;
      consider(a, b, c);
      if (scanned > maxTriangles) break;
    }
  }

  return found;
}

export type PaintShapeMode = 'disc' | 'sphere';

/**
 * `?paintShape=disc|sphere` (or `localStorage.paintShape`), default `sphere`.
 * The disc path stays available as an escape hatch and for A/B comparisons.
 */
export function paintShapeMode(
  search: string = typeof window === 'undefined' ? '' : window.location.search,
): PaintShapeMode {
  const param = new URLSearchParams(search).get('paintShape');
  if (param === 'disc') return 'disc';
  if (param === 'sphere') return 'sphere';
  try {
    return window.localStorage.getItem('paintShape') === 'disc' ? 'disc' : 'sphere';
  } catch {
    return 'sphere';
  }
}
