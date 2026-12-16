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
  /** Milliseconds spent baking deformed copies of skinned meshes. */
  readonly freezeMs: number;
  readonly triangleCount: number;
  readonly buildMs: number;
  /** Skinned meshes left on three's own (unaccelerated) raycast. */
  readonly skinnedSkipped: number;
  /**
   * Skinned meshes accelerated on their bind-pose geometry. Correct only while
   * the skeleton stays in the bind pose, which is what the check below proves
   * and what the viewer does (it never plays an animation — step 6.5e).
   */
  readonly skinnedAccelerated: number;
  dispose(): void;
}

type BvhSlot = { boundsTree?: unknown };

/**
 * Meshes whose BVH was built over a FROZEN deformed copy (`SkinnedMesh`): their
 * geometry positions are already the rendered ones, so callers must not apply
 * the bone transform again (step 6.5e).
 */
const frozenMeshes = new WeakMap<THREE.Object3D, THREE.BufferGeometry>();

export function isFrozenMesh(mesh: THREE.Object3D): boolean {
  return frozenMeshes.has(mesh);
}

/**
 * The frozen copy (deformed vertices) a SkinnedMesh was accelerated with, or
 * null. Callers that need vertex positions — the spherical dab gathers them —
 * must read THIS geometry: the mesh's own buffer is still the bind pose.
 */
export function frozenGeometryOf(mesh: THREE.Object3D): THREE.BufferGeometry | null {
  return frozenMeshes.get(mesh) ?? null;
}

const IDENTITY = new THREE.Matrix4();

/**
 * True when every bone is exactly where it would be in the bind pose, i.e. the
 * skinned result is the geometry itself. three-mesh-bvh raycasts the geometry
 * buffer and ignores skinning, so this is the only case where accelerating a
 * SkinnedMesh cannot change a hit (step 6.5e; Spider-Man's raycast cost 64 ms
 * per pointer move without the BVH).
 */
export function isSkeletonInBindPose(mesh: THREE.SkinnedMesh): boolean {
  return bindPoseDeviation(mesh) <= 1e-3;
}

/** Largest |M - I| of `bindMatrixInverse * bone.matrixWorld * boneInverse * bindMatrix`. */
export function bindPoseDeviation(mesh: THREE.SkinnedMesh): number {
  const skeleton = mesh.skeleton;
  if (!skeleton || skeleton.bones.length === 0) return Number.POSITIVE_INFINITY;
  const skins = skeleton.boneInverses;
  const bone = new THREE.Matrix4();
  const out = new THREE.Matrix4();
  let worst = 0;
  for (let index = 0; index < skeleton.bones.length; index += 1) {
    const current = skeleton.bones[index];
    const inverse = skins[index];
    if (!current || !inverse) return Number.POSITIVE_INFINITY;
    // bindMatrixInverse * bone.matrixWorld * boneInverse * bindMatrix == I
    out.multiplyMatrices(mesh.bindMatrixInverse, current.matrixWorld);
    bone.multiplyMatrices(out, inverse);
    out.multiplyMatrices(bone, mesh.bindMatrix);
    const e = out.elements;
    const i = IDENTITY.elements;
    for (let k = 0; k < 16; k += 1) {
      worst = Math.max(worst, Math.abs(e[k]! - i[k]!));
    }
  }
  return worst;
}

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
  let skinnedSkipped = 0;
  let skinnedAccelerated = 0;
  let freezeMs = 0;
  const frozen: Array<{ mesh: THREE.Mesh; clone: THREE.BufferGeometry; tree: MeshBVH }> = [];

  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const geometry = mesh.geometry;
    const pos = geometry.getAttribute('position');
    if (!pos) return;
    // `three-mesh-bvh` raycasts the geometry buffer and ignores skinning, so a
    // SkinnedMesh is accelerated over a FROZEN copy of the deformed vertices
    // (step 6.5e): the copy is exactly what the GPU draws while no animation
    // plays, which is the only case the viewer ever has (it never creates an
    // AnimationMixer). A measured Spider-Man carries a pose that differs from
    // its inverseBindMatrices by ~100 units, so "bind pose" is not a usable
    // condition; the frozen copy is correct for any static pose.
    const skinned = mesh as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh) {
      if (
        !skinned.applyBoneTransform ||
        !skinned.skeleton ||
        !geometry.getAttribute('skinIndex') ||
        !geometry.getAttribute('skinWeight')
      ) {
        // No skinning data (a malformed file): keep three's own raycast instead
        // of freezing a copy we cannot compute.
        skinnedSkipped += 1;
        return;
      }
      const freezeStart = performance.now();
      // A plain Float32 attribute on purpose: glTF often stores POSITION as an
      // interleaved attribute, and writing a cloned interleaved attribute would
      // scribble over the shared buffer (measured: a body whose frozen tree and
      // frozen vertices disagreed, so the spherical dab found nothing).
      const positions = new THREE.BufferAttribute(new Float32Array(pos.count * 3), 3);
      const source = new THREE.Vector3();
      const target = new THREE.Vector3();
      for (let vertex = 0; vertex < pos.count; vertex += 1) {
        source.fromBufferAttribute(pos, vertex);
        target.copy(source);
        skinned.applyBoneTransform(vertex, target);
        positions.setXYZ(vertex, target.x, target.y, target.z);
      }
      const clone = geometry.clone();
      clone.setAttribute('position', positions);
      // A geometry whose vertices all collapse to one point (missing skin
      // weights, a broken file) must not replace the real one: keep three's
      // raycast instead of accelerating garbage.
      const frozenBounds = new THREE.Box3().setFromBufferAttribute(positions);
      if (frozenBounds.isEmpty() || frozenBounds.getSize(new THREE.Vector3()).length() < 1e-9) {
        skinnedSkipped += 1;
        return;
      }
      // The tree lives on the CLONE (`clone.boundsTree`), and both the raycast
      // and the spherical dab read the clone's index/positions. Mixing the real
      // geometry's index with the clone's tree silently produced empty gathers
      // (measured: 89 of 121 dabs on Mario fell back to the UV disc).
      const tree = new MeshBVH(clone);
      (clone as unknown as BvhSlot).boundsTree = tree;
      frozen.push({ mesh, clone, tree });
      frozenMeshes.set(mesh, clone);
      freezeMs += performance.now() - freezeStart;
      skinnedAccelerated += 1;
      saved.push({ mesh, raycast: mesh.raycast, geometry, ownedTree: false });
      // three-mesh-bvh's `acceleratedRaycast` reads `this.geometry.boundsTree`;
      // the clone's tree is used explicitly instead, so the mesh keeps its own
      // (bind-pose) geometry for rendering.
      mesh.raycast = function frozenRaycast(
        this: THREE.Mesh,
        raycaster: THREE.Raycaster,
        intersects: THREE.Intersection[],
      ): void {
        tree.raycastObject3D(this, raycaster, intersects);
      };
      triangles += Math.floor((geometry.getIndex() ? geometry.getIndex()!.count : pos.count) / 3);
      return;
    }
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
    freezeMs,
    skinnedSkipped,
    skinnedAccelerated,
    dispose() {
      for (const entry of saved) {
        entry.mesh.raycast = entry.raycast;
        if (entry.ownedTree) {
          delete (entry.geometry as unknown as BvhSlot).boundsTree;
        }
      }
      for (const entry of frozen) {
        delete (entry.mesh.geometry as unknown as BvhSlot).boundsTree;
        frozenMeshes.delete(entry.mesh);
        entry.clone.dispose();
      }
      frozen.length = 0;
      saved.length = 0;
      builtGeometries.clear();
    },
  };
}
