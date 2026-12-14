import * as THREE from 'three';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';

/**
 * Lazy BVH acceleration for paint raycasting (step 6.5c-3b, MIT:
 * `three-mesh-bvh@0.10.1`, peer `three >= 0.159.0`, verified on `three@0.187.0`).
 *
 * Built lazily when entering paint mode and released when leaving it, so
 * normal viewing pays zero extra memory or build time. Attaches the BVH
 * directly to each geometry's `boundsTree` and overrides `mesh.raycast` only
 * for the duration of the paint session — restoring the original method on
 * `dispose()`.
 */

export interface PaintBvhHandle {
  readonly meshCount: number;
  readonly triangleCount: number;
  readonly buildMs: number;
  dispose(): void;
}

type BvhSlot = { boundsTree?: unknown };

export function attachPaintBvh(root: THREE.Object3D): PaintBvhHandle {
  const started = performance.now();
  const saved: Array<{
    mesh: THREE.Mesh;
    raycast: THREE.Mesh['raycast'];
    geometry: THREE.BufferGeometry;
    ownedTree: boolean;
  }> = [];
  const builtGeometries = new Set<THREE.BufferGeometry>();
  let triangles = 0;

  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    // `three-mesh-bvh`'s acceleratedRaycast operates on the static bind-pose
    // buffer and does not apply skinning/morph weights, so keep three's own
    // raycast for SkinnedMesh (e.g. Mario and Spider-Man).
    if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) return;
    const geometry = mesh.geometry;
    const pos = geometry.getAttribute('position');
    if (!pos) return;
    const index = geometry.getIndex();
    triangles += Math.floor((index ? index.count : pos.count) / 3);

    const slot = geometry as unknown as BvhSlot;
    let ownedTree = false;
    if (!slot.boundsTree && !builtGeometries.has(geometry)) {
      slot.boundsTree = new MeshBVH(geometry);
      builtGeometries.add(geometry);
      ownedTree = true;
    }

    saved.push({ mesh, raycast: mesh.raycast, geometry, ownedTree });
    mesh.raycast = acceleratedRaycast;
  });

  const buildMs = performance.now() - started;

  return {
    meshCount: saved.length,
    triangleCount: triangles,
    buildMs,
    dispose() {
      for (const entry of saved) {
        entry.mesh.raycast = entry.raycast;
        if (entry.ownedTree) {
          delete (entry.geometry as unknown as BvhSlot).boundsTree;
        }
      }
      saved.length = 0;
      builtGeometries.clear();
    },
  };
}
