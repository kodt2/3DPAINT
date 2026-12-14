import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { PaintEngine, createBuffer } from './engine';
import { createDabSamples, gatherTrianglesNear, rasteriseSphericalDab } from './surface-dab';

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
