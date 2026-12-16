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

function push(samples: DabSamples, index: number, coverage: number): void {
  ensureCapacity(samples, samples.count + 1);
  samples.indices[samples.count] = index;
  samples.coverages[samples.count] = coverage;
  samples.count += 1;
}

/**
 * Rasterises one spherical dab over the given triangles.
 *
 * For every texel centre inside a triangle the interpolated 3D position is
 * compared with the brush centre: texels farther than `worldRadius` are
 * skipped, which is exactly the "no spill onto another island" rule. Coverage
 * uses the same smoothstep falloff as the disc dab, measured on the 3D
 * distance so a stretched unwrap cannot make the brush elliptical.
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
  const { center } = options;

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
    const ax = triangle.t0.x + shiftX;
    const ay = triangle.t0.y + shiftY;
    const bx = triangle.t1.x + shiftX;
    const by = triangle.t1.y + shiftY;
    const cx = triangle.t2.x + shiftX;
    const cy = triangle.t2.y + shiftY;

    const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(det) < 1e-12) return;

    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)) - 1);
    const maxX = Math.min(width - 1, Math.ceil(Math.max(ax, bx, cx)) + 1);
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy)) - 1);
    const maxY = Math.min(height - 1, Math.ceil(Math.max(ay, by, cy)) + 1);
    if (minX > maxX || minY > maxY) return;

    const invDet = 1 / det;
    for (let y = minY; y <= maxY; y += 1) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x += 1) {
        const px = x + 0.5;
        const l1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) * invDet;
        if (l1 < -1e-6) continue;
        const l2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) * invDet;
        if (l2 < -1e-6) continue;
        const l3 = 1 - l1 - l2;
        if (l3 < -1e-6) continue;

        // 3D position of the texel centre on this triangle.
        const wx = triangle.p0.x * l1 + triangle.p1.x * l2 + triangle.p2.x * l3;
        const wy = triangle.p0.y * l1 + triangle.p1.y * l2 + triangle.p2.y * l3;
        const wz = triangle.p0.z * l1 + triangle.p1.z * l2 + triangle.p2.z * l3;
        const distance = Math.hypot(wx - center.x, wy - center.y, wz - center.z);
        if (distance > radius) continue;

        let coverage = 1;
        if (distance > inner) {
          const t = (radius - distance) / span;
          coverage = t * t * (3 - 2 * t);
        }
        if (coverage <= 0) continue;
        push(samples, y * width + x, coverage);
      }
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
