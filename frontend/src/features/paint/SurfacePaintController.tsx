import { useEffect, useRef } from 'react';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { PaintSurfaces } from './surface';
import { uvToTexel } from './surface';
import {
  computeTriangleDensity,
  sampleScreenSegment,
  texelRadiusFromWorld,
  worldRadiusFromScreen,
  type SurfaceHitSample,
  type Vec2,
} from './surface-stroke';

/**
 * Surface-space paint controller mounted inside r3f `<Canvas>` (step 6.5c-3b).
 *
 * Replaces UV-line interpolation between pointermove events:
 *  - listens on `gl.domElement` with `getCoalescedEvents()`;
 *  - samples in SCREEN space (step <= 30% of the screen brush radius);
 *  - raycasts each sample against `object` (accelerated by lazy MeshBVH);
 *  - recursively subdivides when adjacent 3D hits exceed ~0.5 * worldRadius;
 *  - NEVER bridges a gap (miss, mesh/material change, depth/3D jump);
 *  - sizes each dab from the LOCAL UV/3D density of the hit triangle;
 *  - stamps individual dabs via `onDab` (never draws a UV line).
 */

export interface SurfacePaintControllerProps {
  active: boolean;
  object: THREE.Object3D;
  surfaces: { current: PaintSurfaces | null };
  /** Screen-space brush radius in CSS px (synced with the cursor ring). */
  screenRadiusPx: number;
  /** Fallback texel radius when a triangle has degenerate UVs. */
  fallbackTexelRadius: number;
  onBeginStroke: (materialIndex: number) => void;
  onDab: (materialIndex: number, texel: Vec2, texelRadius: number) => void;
  onEndStroke: () => void;
}

export function SurfacePaintController({
  active,
  object,
  surfaces,
  screenRadiusPx,
  fallbackTexelRadius,
  onBeginStroke,
  onDab,
  onEndStroke,
}: SurfacePaintControllerProps) {
  const { camera, gl } = useThree();
  const paintingRef = useRef(false);
  const lastScreenRef = useRef<Vec2 | null>(null);
  const lastHitRef = useRef<SurfaceHitSample | null>(null);
  const activeMaterialRef = useRef<number | null>(null);

  // Reusable scratch objects to keep pointer moves allocation-light.
  const raycasterRef = useRef(new THREE.Raycaster());
  const ndcRef = useRef(new THREE.Vector2());
  const p0Ref = useRef(new THREE.Vector3());
  const p1Ref = useRef(new THREE.Vector3());
  const p2Ref = useRef(new THREE.Vector3());

  useEffect(() => {
    if (!active) return undefined;
    const dom = gl.domElement;

    const raycastAt = (screen: Vec2): SurfaceHitSample | null => {
      const session = surfaces.current;
      if (!session) return null;

      const rect = dom.getBoundingClientRect();
      if (!(rect.width > 0) || !(rect.height > 0)) return null;

      const ndc = ndcRef.current;
      ndc.x = (screen.x / rect.width) * 2 - 1;
      ndc.y = -(screen.y / rect.height) * 2 + 1;

      const raycaster = raycasterRef.current;
      raycaster.setFromCamera(ndc, camera);
      const intersections = raycaster.intersectObject(object, true);
      if (intersections.length === 0) return null;

      const hit = intersections[0];
      const mesh = hit.object as THREE.Mesh;
      if (!mesh || !mesh.isMesh) return null;

      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const matSlot = hit.face?.materialIndex ?? 0;
      const hitMaterial = materials[matSlot] ?? materials[0] ?? null;
      const materialIndex = session.indexOf(hitMaterial);
      if (materialIndex === null) return null;

      const surface = session.byIndex.get(materialIndex);
      if (!surface) return null;

      const uvAttr = mesh.geometry?.getAttribute(`uv${surface.texCoord > 0 ? surface.texCoord : ''}`)
        ?? mesh.geometry?.getAttribute('uv');
      if (!hit.uv && !uvAttr) return null;

      const u = hit.uv ? hit.uv.x : 0;
      const v = hit.uv ? hit.uv.y : 0;
      const texel = uvToTexel(u, v, surface.width, surface.height, surface.uvTransform);
      if (!texel) return null;

      const perspective = camera as THREE.PerspectiveCamera;
      const fovRad =
        perspective.isPerspectiveCamera && perspective.fov
          ? THREE.MathUtils.degToRad(perspective.fov)
          : Math.PI / 4;
      const worldRadius = worldRadiusFromScreen(screenRadiusPx, hit.distance, fovRad, rect.height);

      let density: number | null = null;
      const posAttr = mesh.geometry?.getAttribute('position');
      if (hit.face && posAttr && uvAttr) {
        const { a, b, c } = hit.face;
        const p0 = p0Ref.current.fromBufferAttribute(posAttr, a).applyMatrix4(mesh.matrixWorld);
        const p1 = p1Ref.current.fromBufferAttribute(posAttr, b).applyMatrix4(mesh.matrixWorld);
        const p2 = p2Ref.current.fromBufferAttribute(posAttr, c).applyMatrix4(mesh.matrixWorld);
        const uv0 = { x: uvAttr.getX(a), y: uvAttr.getY(a) };
        const uv1 = { x: uvAttr.getX(b), y: uvAttr.getY(b) };
        const uv2 = { x: uvAttr.getX(c), y: uvAttr.getY(c) };
        density = computeTriangleDensity(
          p0,
          p1,
          p2,
          uv0,
          uv1,
          uv2,
          surface.width,
          surface.height,
        );
      }

      const texelRadius = texelRadiusFromWorld(worldRadius, density, fallbackTexelRadius);
      return {
        point: { x: hit.point.x, y: hit.point.y, z: hit.point.z },
        depth: hit.distance,
        meshId: mesh.uuid,
        materialIndex,
        texel,
        texelRadius,
        worldRadius,
      };
    };

    const stampHit = (hit: SurfaceHitSample) => {
      if (activeMaterialRef.current !== hit.materialIndex) {
        if (activeMaterialRef.current !== null) {
          onEndStroke();
        }
        activeMaterialRef.current = hit.materialIndex;
        onBeginStroke(hit.materialIndex);
      }
      onDab(hit.materialIndex, hit.texel, hit.texelRadius);
    };

    const toLocalScreen = (event: PointerEvent): Vec2 => {
      const rect = dom.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };

    const onPointerDown = (event: PointerEvent) => {
      // Only left button without Alt (camera keeps right/middle/Alt+left).
      if (event.button !== 0 || event.altKey) return;
      const screen = toLocalScreen(event);
      const hit = raycastAt(screen);
      if (!hit) return;

      event.stopPropagation();
      paintingRef.current = true;
      lastScreenRef.current = screen;
      lastHitRef.current = hit;
      activeMaterialRef.current = hit.materialIndex;
      onBeginStroke(hit.materialIndex);
      onDab(hit.materialIndex, hit.texel, hit.texelRadius);
      document.body.classList.add('paint-cursor');
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!paintingRef.current) return;
      const events =
        typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : [event];
      const batch = events.length > 0 ? events : [event];

      for (const sampleEvent of batch) {
        const curScreen = toLocalScreen(sampleEvent);
        const curHit = raycastAt(curScreen);
        const prevScreen = lastScreenRef.current;
        const prevHit = lastHitRef.current;

        if (prevScreen) {
          const hits = sampleScreenSegment(
            prevScreen,
            curScreen,
            raycastAt,
            { screenRadiusPx },
            prevHit,
            curHit,
          );
          for (const h of hits) {
            stampHit(h);
          }
        } else if (curHit) {
          stampHit(curHit);
        }

        lastScreenRef.current = curScreen;
        lastHitRef.current = curHit;
      }
    };

    const finish = () => {
      if (!paintingRef.current) return;
      paintingRef.current = false;
      lastScreenRef.current = null;
      lastHitRef.current = null;
      if (activeMaterialRef.current !== null) {
        activeMaterialRef.current = null;
        onEndStroke();
      }
      document.body.classList.remove('paint-cursor');
    };

    dom.addEventListener('pointerdown', onPointerDown);
    dom.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    return () => {
      finish();
      dom.removeEventListener('pointerdown', onPointerDown);
      dom.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
    };
  }, [
    active,
    camera,
    fallbackTexelRadius,
    gl,
    object,
    onBeginStroke,
    onDab,
    onEndStroke,
    screenRadiusPx,
    surfaces,
  ]);

  return null;
}
