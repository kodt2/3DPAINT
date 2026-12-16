import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { attachPaintBvh, bindPoseDeviation, isFrozenMesh } from './bvh';

/**
 * Skinned-mesh acceleration (step 6.5e).
 *
 * three-mesh-bvh raycasts the geometry buffer and ignores skinning, so a
 * SkinnedMesh may only be accelerated while the skeleton is in the bind pose —
 * then the buffer IS the surface the user sees (Spider-Man: 64 ms per
 * pointer move without it, all of it in `THREE.SkinnedMesh.raycast`).
 * An animated model must keep three's own raycast, and the checks below pin
 * both cases.
 */
function makeSkinnedMesh(): THREE.SkinnedMesh {
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  // A skinned geometry needs skinIndex/skinWeight, like a real glTF mesh.
  const count = geometry.getAttribute('position').count;
  geometry.setAttribute(
    'skinIndex',
    new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4),
  );
  // Full weight on the first bone: zero weights collapse every vertex to the
  // origin, which the freeze guard (rightly) rejects.
  const weights = new Float32Array(count * 4);
  for (let vertex = 0; vertex < count; vertex += 1) weights[vertex * 4] = 1;
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
  const material = new THREE.MeshStandardMaterial();
  const bone = new THREE.Bone();
  const skeleton = new THREE.Skeleton([bone]);
  const mesh = new THREE.SkinnedMesh(geometry, material);
  mesh.add(bone);
  mesh.bind(skeleton);
  mesh.updateMatrixWorld(true);
  return mesh;
}

describe('bindPoseDeviation', () => {
  it('is zero for a freshly bound skeleton', () => {
    expect(bindPoseDeviation(makeSkinnedMesh())).toBeLessThan(1e-6);
  });

  it('grows when a bone is moved', () => {
    const mesh = makeSkinnedMesh();
    mesh.skeleton.bones[0]!.position.set(0.5, 0, 0);
    mesh.skeleton.bones[0]!.updateMatrixWorld(true);
    expect(bindPoseDeviation(mesh)).toBeGreaterThan(0.1);
  });
});

describe('attachPaintBvh', () => {
  it('accelerates a static mesh and freezes a skinned one', () => {
    const root = new THREE.Group();
    const staticMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    const skinned = makeSkinnedMesh();
    root.add(staticMesh, skinned);
    root.updateMatrixWorld(true);

    const handle = attachPaintBvh(root);
    expect(handle.skinnedAccelerated).toBe(1);
    expect(handle.skinnedSkipped).toBe(0);
    expect(handle.meshCount).toBe(2);
    expect(staticMesh.raycast.name).toBe('acceleratedRaycast');
    // The skinned mesh gets its own raycast: the clone's tree is used
    // explicitly, so the mesh keeps its own geometry for rendering.
    expect(skinned.raycast.name).toBe('frozenRaycast');
    expect(isFrozenMesh(skinned)).toBe(true);
    expect(handle.freezeMs).toBeGreaterThanOrEqual(0);

    handle.dispose();
    expect(isFrozenMesh(skinned)).toBe(false);
  });

  it('freezes a posed skinned mesh at the pose the user sees', () => {
    // Spider-Man carries a pose that differs from its inverseBindMatrices, so
    // the frozen copy — not the "bind pose" — is what has to be accelerated.
    const root = new THREE.Group();
    const mesh = makeSkinnedMesh();
    mesh.skeleton.bones[0]!.position.set(0.5, 0, 0);
    mesh.skeleton.bones[0]!.updateMatrixWorld(true);
    mesh.updateMatrixWorld(true);
    root.add(mesh);
    root.updateMatrixWorld(true);

    const handle = attachPaintBvh(root);
    expect(handle.skinnedAccelerated).toBe(1);
    expect(handle.skinnedSkipped).toBe(0);
    expect(isFrozenMesh(mesh)).toBe(true);
    handle.dispose();
  });
});
