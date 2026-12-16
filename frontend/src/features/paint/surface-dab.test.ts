import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { PaintEngine, createBuffer } from './engine';
import { createDabSamples, gatherTrianglesNear, rasteriseSphericalDab } from './surface-dab';
import { attachPaintBvh, isFrozenMesh } from './bvh';

/**
 * Regression test for the "brush painted the gloves" report (step 6.5c-3c).
 *
 * Two islands that touch in UV but are 5 units apart on the surface — exactly
 * the Mario layout (body and gloves share an atlas edge). The legacy disc dab
 * (`engine.dab`, a circle in UV space) paints across the edge; the spherical
 * dab (variant B) rasterises only the triangles inside the brush sphere and
 * drops every texel whose 3D distance to the centre exceeds the radius.
 */

const SIZE = 512;

interface QuadSpec {
  /** World-space x range of the quad. */
  x: [number, number];
  /** World-space z (distance from the painted part). */
  z: number;
  /** UV rectangle. */
  uv: [number, number, number, number];
}

function buildMesh(specs: QuadSpec[]): THREE.Mesh {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (const spec of specs) {
    const [x0, x1] = spec.x;
    const [u0, v0, u1, v1] = spec.uv;
    const base = positions.length / 3;
    // Two triangles of a plane at y in [-1, 1].
    positions.push(x0, -1, spec.z, x1, -1, spec.z, x1, 1, spec.z, x0, 1, spec.z);
    uvs.push(u0, v0, u1, v0, u1, v1, u0, v1);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();

  const material = new THREE.MeshStandardMaterial({ name: 'part' });
  return new THREE.Mesh(geometry, material);
}

function paintSphere(
  engine: PaintEngine,
  mesh: THREE.Mesh,
  center: { x: number; y: number; z: number },
  worldRadius: number,
  color = '#00f0ff',
): number {
  const triangles: Parameters<typeof rasteriseSphericalDab>[0] = [];
  gatherTrianglesNear(
    { mesh, texCoord: 0, uvTransform: null, width: SIZE, height: SIZE },
    center,
    worldRadius,
    triangles,
  );
  const samples = createDabSamples();
  rasteriseSphericalDab(triangles, { center, worldRadius, hardness: 1 }, SIZE, SIZE, samples);
  engine.beginStroke();
  engine.dabShaped(samples, { color, radius: 1, hardness: 1, opacity: 1 });
  engine.endStroke();
  return samples.count;
}

/** Texel index of a UV point, matching the engine's `uvToPixel`. */
function texel(u: number, v: number): number {
  const x = Math.min(SIZE - 1, Math.max(0, Math.floor(u * SIZE)));
  const y = Math.min(SIZE - 1, Math.max(0, Math.floor(v * SIZE)));
  return y * SIZE + x;
}

function isPainted(pixels: Uint8ClampedArray, index: number): boolean {
  const base = index * 4;
  // Base is white; the dab colour is cyan.
  return pixels[base + 2] > 150 && pixels[base] < 200;
}

describe('spherical dab does not leak onto a neighbouring UV island', () => {
  it('documents the legacy disc leak (baseline for the report)', () => {
    const engine = new PaintEngine(createBuffer(SIZE, SIZE));
    // Island B starts at u = 0.45, the dab sits on island A near that edge.
    const center = { x: SIZE * 0.45, y: SIZE * 0.225 };
    engine.beginStroke();
    engine.dab(center, { color: '#00f0ff', radius: 64, hardness: 1, opacity: 1 });
    engine.endStroke();

    // u = 0.47 is ~10 texels into island B, far from the 3D centre (z = 5).
    expect(isPainted(engine.pixels, texel(0.47, 0.225))).toBe(true);
  });

  it('leaves the far island clean when the dab is clipped to the surface sphere', () => {
    const mesh = buildMesh([
      { x: [-1, 0], z: 0, uv: [0.05, 0.05, 0.45, 0.4] },
      { x: [0, 1], z: 5, uv: [0.45, 0.05, 0.9, 0.4] },
    ]);
    const engine = new PaintEngine(createBuffer(SIZE, SIZE));
    // The hit point sits on the seam of island A (world x = 0, y = 0, z = 0).
    const painted = paintSphere(engine, mesh, { x: 0, y: 0, z: 0 }, 0.5);

    expect(painted).toBeGreaterThan(0);
    // Island A (the hit part) is painted...
    expect(isPainted(engine.pixels, texel(0.3, 0.225))).toBe(true);
    // ...and island B, which is adjacent in UV but 5 units away, is untouched,
    // including the texels immediately across the shared UV edge.
    for (const u of [0.452, 0.47, 0.5, 0.6]) {
      expect(isPainted(engine.pixels, texel(u, 0.225))).toBe(false);
    }
  });

  it('still paints a part that is close in 3D but far in UV', () => {
    const mesh = buildMesh([
      { x: [-1, 0], z: 0, uv: [0.05, 0.05, 0.45, 0.4] },
      { x: [0, 1], z: 0.05, uv: [0.8, 0.6, 0.95, 0.9] },
    ]);
    const engine = new PaintEngine(createBuffer(SIZE, SIZE));
    paintSphere(engine, mesh, { x: 0, y: 0, z: 0 }, 0.5);

    // Physically continuous surfaces must stay paintable even when their UV
    // islands are far apart: the sphere covers them, so the texels are painted.
    expect(isPainted(engine.pixels, texel(0.87, 0.75))).toBe(true);
  });

  it('uses the BVH when the geometry has one (same result, fewer candidates)', () => {
    const mesh = buildMesh([
      { x: [-1, 0], z: 0, uv: [0.05, 0.05, 0.45, 0.4] },
      { x: [0, 1], z: 5, uv: [0.45, 0.05, 0.9, 0.4] },
    ]);
    const geometry = mesh.geometry;
    (geometry as unknown as { boundsTree?: MeshBVH }).boundsTree = new MeshBVH(geometry);
    mesh.raycast = acceleratedRaycast;

    const engine = new PaintEngine(createBuffer(SIZE, SIZE));
    const painted = paintSphere(engine, mesh, { x: 0, y: 0, z: 0 }, 0.5);
    expect(painted).toBeGreaterThan(0);
    expect(isPainted(engine.pixels, texel(0.3, 0.225))).toBe(true);
    expect(isPainted(engine.pixels, texel(0.47, 0.225))).toBe(false);
  });
});

describe('rasteriseSphericalDab', () => {
  const triangle = {
    p0: { x: -1, y: -1, z: 0 },
    p1: { x: 1, y: -1, z: 0 },
    p2: { x: 1, y: 1, z: 0 },
    t0: { x: 0, y: 0 },
    t1: { x: 64, y: 0 },
    t2: { x: 64, y: 64 },
  };

  it('covers texels inside the sphere and skips the ones outside', () => {
    const samples = rasteriseSphericalDab(
      [triangle],
      { center: { x: 0, y: 0, z: 0 }, worldRadius: 0.5, hardness: 1 },
      64,
      64,
    );
    expect(samples.count).toBeGreaterThan(0);
    for (let i = 0; i < samples.count; i += 1) {
      expect(samples.indices[i]).toBeGreaterThanOrEqual(0);
      expect(samples.indices[i]).toBeLessThan(64 * 64);
      expect(samples.coverages[i]).toBeGreaterThan(0);
      expect(samples.coverages[i]).toBeLessThanOrEqual(1);
    }
  });

  it('is empty when the sphere does not reach the triangle', () => {
    const samples = rasteriseSphericalDab(
      [triangle],
      { center: { x: 0, y: 0, z: 10 }, worldRadius: 0.5, hardness: 1 },
      64,
      64,
    );
    expect(samples.count).toBe(0);
  });

  it('makes the rim softer with a lower hardness', () => {
    const soft = rasteriseSphericalDab(
      [triangle],
      { center: { x: 0, y: 0, z: 0 }, worldRadius: 0.9, hardness: 0 },
      64,
      64,
    );
    let softest = 1;
    for (let i = 0; i < soft.count; i += 1) {
      softest = Math.min(softest, soft.coverages[i]);
    }
    expect(softest).toBeLessThan(0.5);
  });
});

describe('the gather works in the mesh local space (step 6.5e)', () => {
  /**
   * The BVH stores bounds in the geometry's local space while the brush centre
   * is world space; the previous code compared them directly and returned ZERO
   * candidates for any mesh whose transform was not identity — which is what a
   * loaded glTF usually has (Spider-Man scales and rotates its meshes), so the
   * spherical dab silently fell back to a UV disc.
   */
  function transformedMesh(): THREE.Mesh {
    const mesh = buildMesh([{ x: [0, 2], z: 0, uv: [0, 0, 1, 1] }]);
    mesh.position.set(10, 0, 0);
    mesh.scale.setScalar(2);
    mesh.rotation.y = Math.PI / 3;
    mesh.updateMatrixWorld(true);
    return mesh;
  }

  it('finds triangles when the mesh is moved, rotated and scaled', () => {
    const mesh = transformedMesh();
    const triangles: Parameters<typeof rasteriseSphericalDab>[0] = [];
    // A point on the quad: local (1, 0, 0) -> world.
    const center = new THREE.Vector3(1, 0, 0).applyMatrix4(mesh.matrixWorld);
    const found = gatherTrianglesNear(
      { mesh, texCoord: 0, uvTransform: null, width: SIZE, height: SIZE },
      { x: center.x, y: center.y, z: center.z },
      2.5,
      triangles,
    );
    expect(found).toBeGreaterThan(0);
    expect(triangles.length).toBeGreaterThan(0);
    // The gathered corners are in WORLD space (the dab compares 3D distances).
    const p0 = triangles[0]!.p0;
    const local = new THREE.Vector3(p0.x, p0.y, p0.z).applyMatrix4(
      new THREE.Matrix4().copy(mesh.matrixWorld).invert(),
    );
    expect(local.x).toBeGreaterThanOrEqual(-0.01);
    expect(local.x).toBeLessThanOrEqual(2.01);
  });

  it('uses the BVH bounds in the same space', () => {
    const mesh = transformedMesh();
    const geometry = mesh.geometry as THREE.BufferGeometry;
    (geometry as unknown as { boundsTree?: MeshBVH }).boundsTree = new MeshBVH(geometry);
    mesh.raycast = acceleratedRaycast;

    const withBvh: Parameters<typeof rasteriseSphericalDab>[0] = [];
    const center = new THREE.Vector3(1, 0, 0).applyMatrix4(mesh.matrixWorld);
    gatherTrianglesNear(
      { mesh, texCoord: 0, uvTransform: null, width: SIZE, height: SIZE },
      { x: center.x, y: center.y, z: center.z },
      2.5,
      withBvh,
    );
    expect(withBvh.length).toBeGreaterThan(0);
    delete (geometry as unknown as { boundsTree?: MeshBVH }).boundsTree;
  });
});

describe('the BVH primitive order is resolved (step 6.5e)', () => {
  /**
   * three-mesh-bvh 0.10 builds an INDIRECT tree: the triangles are permuted, so
   * a range offset is a primitive index, not an index-buffer offset. On a small
   * mesh every triangle is near the brush and the bug hid; on a 1 800-vertex
   * body it made 89 of 121 dabs gather the wrong triangles and silently fall
   * back to the UV disc.
   */
  it('picks the triangles under the brush, not the first ones in the buffer', () => {
    // 400 quads in a row along x, each 0.05 wide: a brush of 0.1 must find
    // only a couple of them, wherever they are in the buffer.
    const specs: QuadSpec[] = [];
    for (let index = 0; index < 400; index += 1) {
      // Buffer order must differ from spatial order, or an indirect BVH's
      // permutation happens to be the identity and the bug stays hidden.
      const slot = (index * 37) % 400;
      const x0 = slot * 0.05;
      specs.push({ x: [x0, x0 + 0.05], z: 0, uv: [slot / 400, 0, (slot + 1) / 400, 1] });
    }
    const mesh = buildMesh(specs);
    const geometry = mesh.geometry as THREE.BufferGeometry;
    (geometry as unknown as { boundsTree?: MeshBVH }).boundsTree = new MeshBVH(geometry);
    mesh.updateMatrixWorld(true);

    const triangles: Parameters<typeof rasteriseSphericalDab>[0] = [];
    const found = gatherTrianglesNear(
      { mesh, texCoord: 0, uvTransform: null, width: SIZE, height: SIZE },
      { x: 10.0, y: 0, z: 0 },
      0.08,
      triangles,
    );
    expect(found).toBeGreaterThan(0);
    expect(found).toBeLessThan(10);
    for (const triangle of triangles) {
      expect(triangle.p0.x).toBeGreaterThan(9.8);
      expect(triangle.p0.x).toBeLessThan(10.2);
    }
    delete (geometry as unknown as { boundsTree?: MeshBVH }).boundsTree;
  });
});

describe('frozen skinned meshes are gathered from their deformed copy (6.5e)', () => {
  it('finds triangles of a bind-pose skinned mesh that was moved by its transform', () => {
    const mesh = buildMesh([{ x: [0, 2], z: 0, uv: [0, 0, 1, 1] }]);
    // Turn it into a skinned mesh with a single bone (identity skinning).
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const count = geometry.getAttribute('position').count;
    geometry.setAttribute(
      'skinIndex',
      new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4),
    );
    const weights = new Float32Array(count * 4);
    for (let vertex = 0; vertex < count; vertex += 1) weights[vertex * 4] = 1;
    geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
    const bone = new THREE.Bone();
    const skinned = new THREE.SkinnedMesh(geometry, mesh.material as THREE.Material);
    skinned.add(bone);
    skinned.bind(new THREE.Skeleton([bone]));
    skinned.position.set(3, 0, -1);
    skinned.updateMatrixWorld(true);

    const handle = attachPaintBvh(skinned);
    expect(handle.skinnedAccelerated).toBe(1);
    expect(isFrozenMesh(skinned)).toBe(true);

    const center = new THREE.Vector3(1, 0, 0).applyMatrix4(skinned.matrixWorld);
    const triangles: Parameters<typeof rasteriseSphericalDab>[0] = [];
    const found = gatherTrianglesNear(
      { mesh: skinned, texCoord: 0, uvTransform: null, width: SIZE, height: SIZE },
      { x: center.x, y: center.y, z: center.z },
      2.5,
      triangles,
    );
    expect(found).toBeGreaterThan(0);
    handle.dispose();
  });
});

/**
 * Reference implementation (the pre-6.5f code, kept verbatim in spirit): every
 * texel of the triangle's bounding box is tested with the closed-form
 * barycentrics and `Math.hypot`. The optimised rasteriser must produce the SAME
 * texel set with the same coverage — this is the guard that lets the fast path
 * exist at all.
 */
function referenceDab(
  triangles: Parameters<typeof rasteriseSphericalDab>[0],
  options: { center: { x: number; y: number; z: number }; worldRadius: number; hardness: number },
  width: number,
  height: number,
): Map<number, number> {
  const out = new Map<number, number>();
  const radius = Math.max(1e-6, options.worldRadius);
  const inner = radius * Math.min(1, Math.max(0, options.hardness));
  const span = Math.max(1e-6, radius - inner);
  const { center } = options;
  for (const triangle of triangles) {
    const ax = triangle.t0.x;
    const ay = triangle.t0.y;
    const bx = triangle.t1.x;
    const by = triangle.t1.y;
    const cxT = triangle.t2.x;
    const cyT = triangle.t2.y;
    const det = (by - cyT) * (ax - cxT) + (cxT - bx) * (ay - cyT);
    if (Math.abs(det) < 1e-12) continue;
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cxT)) - 1);
    const maxX = Math.min(width - 1, Math.ceil(Math.max(ax, bx, cxT)) + 1);
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cyT)) - 1);
    const maxY = Math.min(height - 1, Math.ceil(Math.max(ay, by, cyT)) + 1);
    if (minX > maxX || minY > maxY) continue;
    const invDet = 1 / det;
    for (let y = minY; y <= maxY; y += 1) {
      const pyT = y + 0.5;
      for (let x = minX; x <= maxX; x += 1) {
        const pxT = x + 0.5;
        const l1 = ((by - cyT) * (pxT - cxT) + (cxT - bx) * (pyT - cyT)) * invDet;
        if (l1 < -1e-6) continue;
        const l2 = ((cyT - ay) * (pxT - cxT) + (ax - cxT) * (pyT - cyT)) * invDet;
        if (l2 < -1e-6) continue;
        const l3 = 1 - l1 - l2;
        if (l3 < -1e-6) continue;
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
        out.set(y * width + x, coverage);
      }
    }
  }
  return out;
}

describe('the optimised rasteriser matches the reference (6.5f)', () => {
  it('produces the same texels and coverage on random triangles', { timeout: 60_000 }, () => {
    // Deterministic pseudo-randomness: a fixed seed, so a failure is repeatable.
    let seed = 12345;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const WIDTH = 96;
    const HEIGHT = 96;
    for (let round = 0; round < 25; round += 1) {
      const triangles: Parameters<typeof rasteriseSphericalDab>[0] = [];
      for (let index = 0; index < 6; index += 1) {
        const corner = () => ({
          x: random() * WIDTH,
          y: random() * HEIGHT,
        });
        const t0 = corner();
        const t1 = corner();
        const t2 = corner();
        const world = () => ({ x: random() * 4 - 2, y: random() * 4 - 2, z: random() * 4 - 2 });
        triangles.push({ t0, t1, t2, p0: world(), p1: world(), p2: world() });
      }
      const center = { x: random() * 4 - 2, y: random() * 4 - 2, z: random() * 4 - 2 };
      const options = {
        center,
        worldRadius: 0.3 + random() * 2.5,
        hardness: random(),
      };
      const samples = createDabSamples();
      rasteriseSphericalDab(triangles, options, WIDTH, HEIGHT, samples);
      const reference = referenceDab(triangles, options, WIDTH, HEIGHT);

      const actual = new Map<number, number>();
      for (let index = 0; index < samples.count; index += 1) {
        actual.set(samples.indices[index]!, samples.coverages[index]!);
      }
      expect(actual.size).toBe(reference.size);
      for (const [texel, coverage] of reference) {
        const got = actual.get(texel);
        expect(got, `texel ${texel} (round ${round})`).toBeDefined();
        expect(Math.abs(got! - coverage)).toBeLessThan(1e-6);
      }
    }
  });
});
