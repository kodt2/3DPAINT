import { useEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import type { PaintSurfaces } from './surface';
import { uvToTexel } from './surface';
import {
  computeTriangleDensity,
  isStrokeGap,
  sampleScreenSegment,
  texelRadiusFromWorld,
  worldRadiusFromScreen,
  type SurfaceHitSample,
  type Vec2,
} from './surface-stroke';
import {
  createDabSamples,
  gatherTrianglesNear,
  paintShapeMode,
  rasteriseSphericalDab,
  type DabSamples,
  type PaintShapeMode,
  type TriangleSample,
} from './surface-dab';
import type { TraceSample } from './diagnostics';

type Vec3Ish = { x: number; y: number; z: number };
import { brushPerf } from './perf';

/** True when two hits describe the same dab (same surface, same texel). */
function isSameStamp(a: SurfaceHitSample, b: SurfaceHitSample): boolean {
  if (a === b) return true;
  return (
    a.meshId === b.meshId &&
    a.materialIndex === b.materialIndex &&
    Math.abs(a.point.x - b.point.x) < 1e-9 &&
    Math.abs(a.point.y - b.point.y) < 1e-9 &&
    Math.abs(a.point.z - b.point.z) < 1e-9
  );
}
import { frozenGeometryOf } from './bvh';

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
 *
 * Step 6.5c-3c adds the spherical dab (variant B): the dab is rasterised from
 * the triangles inside the brush sphere with a 3D distance test, so it cannot
 * leak onto an island that is adjacent in UV but far away on the surface.
 */

export interface SurfacePaintControllerProps {
  active: boolean;
  object: THREE.Object3D;
  surfaces: { current: PaintSurfaces | null };
  /** Screen-space brush radius in CSS px (synced with the cursor ring). */
  screenRadiusPx: number;
  /** Fallback texel radius when a triangle has degenerate UVs. */
  fallbackTexelRadius: number;
  /** Brush hardness for the spherical dab falloff (0..1). */
  hardness?: number;
  /** `disc` = UV circle (legacy), `sphere` = variant B (default). */
  shapeMode?: PaintShapeMode;
  onBeginStroke: (materialIndex: number) => void;
  onDab: (materialIndex: number, texel: Vec2, texelRadius: number) => void;
  onDabShaped?: (materialIndex: number, samples: DabSamples) => void;
  /** GPU prototype dab (step 6.5f, `?paintGpu=1`); absent keeps the CPU path. */
  onDabTriangles?: (
    materialIndex: number,
    triangles: TriangleSample[],
    options: { center: Vec3Ish; worldRadius: number; hardness: number },
  ) => boolean;
  brushColor?: string;
  brushOpacity?: number;
  erase?: boolean;
  onEndStroke: () => void;
  /** Diagnostics hooks (step 6.5c-3c); no-ops unless `?paintDebug=1`. */
  onTraceStart?: (viewport: { width: number; height: number }) => void;
  onTraceSample?: (trace: TraceSample) => void;
  onTraceEnd?: () => void;
}

export function SurfacePaintController({
  active,
  object,
  surfaces,
  screenRadiusPx,
  fallbackTexelRadius,
  hardness = 0.7,
  shapeMode = paintShapeMode(),
  onBeginStroke,
  onDab,
  onDabShaped,
  onDabTriangles,
  brushColor = '#000000',
  brushOpacity = 1,
  erase = false,
  onEndStroke,
  onTraceStart,
  onTraceSample,
  onTraceEnd,
}: SurfacePaintControllerProps) {
  const { camera, gl } = useThree();
  const paintingRef = useRef(false);
  const lastScreenRef = useRef<Vec2 | null>(null);
  const lastHitRef = useRef<SurfaceHitSample | null>(null);
  const lastStampedRef = useRef<SurfaceHitSample | null>(null);
  const activeMaterialRef = useRef<number | null>(null);
  const meshByHit = useRef(new WeakMap<SurfaceHitSample, THREE.Mesh>());

  // Reusable scratch objects to keep pointer moves allocation-light.
  const raycasterRef = useRef(new THREE.Raycaster());
  const ndcRef = useRef(new THREE.Vector2());
  const p0Ref = useRef(new THREE.Vector3());
  const p1Ref = useRef(new THREE.Vector3());
  const p2Ref = useRef(new THREE.Vector3());
  const trianglesRef = useRef<TriangleSample[]>([]);
  const samplesRef = useRef<DabSamples>(createDabSamples());
  /**
   * Step 6.5f: a stroke is queued and stamped inside the animation frame with a
   * time budget. A 128 px brush costs ~8-20 ms per dab, so stamping every
   * pointermove inline stalled the frame and the stroke visibly trailed the
   * mouse. The queue keeps pointer handling cheap and spreads the dabs over
   * frames; order, the "no gap" rule and the last point are preserved.
   */
  const stampQueueRef = useRef<{ hit: SurfaceHitSample; screen: Vec2 }[]>([]);
  const queueHeadRef = useRef(0);
  const endPendingRef = useRef(false);
  const drainRef = useRef<(() => void) | null>(null);

  /**
   * The callbacks and the live brush settings are read through a ref: the
   * viewer re-renders on every dab (`syncHistory`), and with inline callbacks
   * in the dependency list the effect would tear the listeners down in the
   * middle of a stroke — which silently ended the stroke after one dab.
   */
  const liveRef = useRef({
    fallbackTexelRadius,
    hardness,
    screenRadiusPx,
    shapeMode,
    onBeginStroke,
    onDab,
    onDabShaped,
    onDabTriangles,
    brushColor,
    brushOpacity,
    erase,
    onEndStroke,
    onTraceStart,
    onTraceSample,
    onTraceEnd,
  });
  useEffect(() => {
    liveRef.current = {
      fallbackTexelRadius,
      hardness,
      screenRadiusPx,
      shapeMode,
      onBeginStroke,
      onDab,
      onDabShaped,
      onDabTriangles,
      brushColor,
      brushOpacity,
      erase,
      onEndStroke,
      onTraceStart,
      onTraceSample,
      onTraceEnd,
    };
  });

  /**
   * Step 6.5e: the dirty regions of a stroke are uploaded once per frame, not
   * once per dab — and only the dirty rectangle, never the whole canvas.
   */
  useFrame(() => {
    drainRef.current?.();
    const session = surfaces.current;
    if (!session) return;
    // GPU prototype: composite the live stroke once per frame.
    for (const surface of session.list) {
      if (surface.gpu) surface.compositeGpu(brushColor, brushOpacity, erase);
    }
    for (const surface of session.list) {
      surface.uploadDirty(gl);
    }
  });

  useEffect(() => {
    if (!active) return undefined;
    // GPU prototype (`?paintGpu=1`): attach once per session; a surface that
    // cannot (WebGL1, no room) simply keeps the CPU path.
    const session = surfaces.current;
    if (session && brushPerf.enabled) {
      let attached = 0;
      for (const surface of session.list) {
        if (surface.attachGpu(gl)) attached += 1;
      }
      brushPerf.count('gpuSurfaces', attached);
    }
    const dom = gl.domElement;
    const meshes = meshByHit.current;
    // Live values: read at use time so the effect never depends on their
    // identity (a re-render must not interrupt an in-flight stroke).
    const live = () => liveRef.current;

    const raycastAtImpl = (screen: Vec2): SurfaceHitSample | null => {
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
      if (brushPerf.enabled) brushPerf.count('rays');
      brushPerf.count('rayHit', intersections.length > 0 ? 1 : 0);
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

      // Face indices and UVs must come from the same geometry the raycast used:
      // for a frozen skinned mesh that is the deformed copy (step 6.5e).
      const hitGeometry = frozenGeometryOf(mesh) ?? mesh.geometry;
      const uvAttr = hitGeometry?.getAttribute(`uv${surface.texCoord > 0 ? surface.texCoord : ''}`)
        ?? hitGeometry?.getAttribute('uv');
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
      const worldRadius = worldRadiusFromScreen(live().screenRadiusPx, hit.distance, fovRad, rect.height);

      let density: number | null = null;
      const posAttr = hitGeometry?.getAttribute('position');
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

      const texelRadius = texelRadiusFromWorld(worldRadius, density, live().fallbackTexelRadius);
      const sample: SurfaceHitSample = {
        point: { x: hit.point.x, y: hit.point.y, z: hit.point.z },
        depth: hit.distance,
        meshId: mesh.uuid,
        materialIndex,
        texel,
        texelRadius,
        worldRadius,
        faceIndex: hit.faceIndex ?? -1,
        uv: { x: u, y: v },
      };
      meshes.set(sample, mesh);
      return sample;
    };

    /** Times the whole hit resolution (raycast + UV/texel/density) per sample. */
    const raycastAt = (screen: Vec2): SurfaceHitSample | null => {
      if (!brushPerf.enabled) return raycastAtImpl(screen);
      const start = performance.now();
      try {
        return raycastAtImpl(screen);
      } finally {
        brushPerf.add('raycast', performance.now() - start);
      }
    };

    /** Variant B: rasterise the dab over the triangles inside the brush sphere. */
    const stampSpherical = (hit: SurfaceHitSample): boolean => {
      const session = surfaces.current;
      const mesh = meshes.get(hit) ?? null;
      const surface = session?.byIndex.get(hit.materialIndex) ?? null;
      if (!session || !mesh || !surface || !live().onDabShaped) {
        brushPerf.count('sphereNoSurface');
        return false;
      }

      const triangles = trianglesRef.current;
      triangles.length = 0;
      const gatherStart = brushPerf.enabled ? performance.now() : 0;
      gatherTrianglesNear(
        {
          mesh,
          texCoord: surface.texCoord,
          uvTransform: surface.uvTransform,
          width: surface.width,
          height: surface.height,
        },
        hit.point,
        hit.worldRadius,
        triangles,
      );
      if (brushPerf.enabled) {
        brushPerf.add('shapecast', performance.now() - gatherStart);
        brushPerf.count('candidates', triangles.length);
      }
      if (triangles.length === 0) {
        brushPerf.count('sphereNoTriangles');
        return false;
      }

      // GPU prototype (step 6.5f): the same triangles are rasterised into the
      // stroke mask on the GPU, so the CPU never touches 300k texels per dab.
      const surfaceReady = session.byIndex.get(hit.materialIndex) ?? null;
      if (surfaceReady?.gpu && live().onDabTriangles) {
        return live().onDabTriangles!(hit.materialIndex, triangles, {
          center: hit.point,
          worldRadius: hit.worldRadius,
          hardness: live().hardness,
        });
      }

      const rasterStart = brushPerf.enabled ? performance.now() : 0;
      const samples = rasteriseSphericalDab(
        triangles,
        { center: hit.point, worldRadius: hit.worldRadius, hardness: live().hardness },
        surface.width,
        surface.height,
        samplesRef.current,
      );
      if (brushPerf.enabled) {
        brushPerf.add('rasterise', performance.now() - rasterStart);
        brushPerf.count('texels', samples.count);
      }
      if (samples.count === 0) {
        brushPerf.count('sphereNoTexels');
        return false;
      }
      live().onDabShaped!(hit.materialIndex, samples);
      return true;
    };

    const stampHitNow = (hit: SurfaceHitSample, screen: Vec2) => {
      const prevStamped = lastStampedRef.current;
      // Step 6.5f: `sampleScreenSegment` returns the previous hit again as the
      // first hit of every segment, so every pointer move stamped the same
      // point twice — double the rasterisation work, invisible on screen. A hit
      // identical to the last stamped one is skipped.
      if (prevStamped !== null && isSameStamp(prevStamped, hit)) {
        brushPerf.count('duplicateDabsSkipped');
        live().onTraceSample?.({ screen, hit, gap: false });
        return;
      }
      const gap = prevStamped !== null && isStrokeGap(prevStamped, hit);

      if (activeMaterialRef.current !== hit.materialIndex) {
        if (activeMaterialRef.current !== null) {
          live().onEndStroke();
        }
        activeMaterialRef.current = hit.materialIndex;
        live().onBeginStroke(hit.materialIndex);
      }

      if (live().shapeMode !== 'sphere' || !stampSpherical(hit)) {
        live().onDab(hit.materialIndex, hit.texel, hit.texelRadius);
      }
      lastStampedRef.current = hit;
      live().onTraceSample?.({ screen, hit, gap });
    };

    /** Time budget for all dabs of one frame (target: ≤ 8 ms per frame). */
    const DAB_FRAME_BUDGET_MS = 6;

    /**
     * Stamps queued dabs until the frame budget is spent, then leaves the rest
     * for the next frame. At least one dab is stamped per call, so a very
     * expensive brush still makes progress instead of livelocking.
     */
    const drainQueue = () => {
      const queue = stampQueueRef.current;
      if (queue.length === 0 && !endPendingRef.current) return;
      const started = brushPerf.enabled ? performance.now() : 0;
      let head = queueHeadRef.current;
      let stamped = 0;
      while (head < queue.length) {
        if (stamped > 0 && performance.now() - started > DAB_FRAME_BUDGET_MS) break;
        const item = queue[head]!;
        head += 1;
        stamped += 1;
        stampHitNow(item.hit, item.screen);
      }
      queueHeadRef.current = head;
      if (head >= queue.length) {
        queue.length = 0;
        queueHeadRef.current = 0;
      }
      brushPerf.count('drainedDabs', stamped);
      brushPerf.recordMax('queueDepthMax', queue.length - queueHeadRef.current);

      if (queue.length === 0 && endPendingRef.current) {
        endPendingRef.current = false;
        finishStrokeNow();
      }
    };
    drainRef.current = drainQueue;

    const enqueue = (hit: SurfaceHitSample, screen: Vec2) => {
      stampQueueRef.current.push({ hit, screen });
      brushPerf.recordMax('queueDepthMax', stampQueueRef.current.length - queueHeadRef.current);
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
      lastStampedRef.current = null;
      activeMaterialRef.current = hit.materialIndex;
      const rect = dom.getBoundingClientRect();
      brushPerf.startStroke();
      brushPerf.recordMax('strokeStartRadiusPx', live().screenRadiusPx);
      live().onTraceStart?.({ width: rect.width, height: rect.height });
      live().onBeginStroke(hit.materialIndex);
      enqueue(hit, screen);
      document.body.classList.add('paint-cursor');
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!paintingRef.current) return;
      const started = brushPerf.enabled ? performance.now() : 0;
      const events =
        typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : [event];
      const batch = events.length > 0 ? events : [event];
      brushPerf.count('pointerMoves');
      brushPerf.count('coalesced', batch.length - 1);
      brushPerf.expectNextFrame(event.timeStamp);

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
            { screenRadiusPx: live().screenRadiusPx },
            prevHit,
            curHit,
          );
          for (const h of hits) {
            enqueue(h, curScreen);
          }
        } else if (curHit) {
          enqueue(curHit, curScreen);
        }

        lastScreenRef.current = curScreen;
        lastHitRef.current = curHit;
      }
      brushPerf.add('handler', performance.now() - started);
    };

    /** Ends the stroke: called when the queue is empty (or on cancel). */
    const finishStrokeNow = () => {
      lastScreenRef.current = null;
      lastHitRef.current = null;
      lastStampedRef.current = null;
      if (activeMaterialRef.current !== null) {
        activeMaterialRef.current = null;
        live().onEndStroke();
      }
      brushPerf.stopStroke();
      // The mip chain is rebuilt by the next frame (`finishStroke` only marks the
      // texture), so measure that frame: it is the "hitch after the stroke".
      brushPerf.probeNextFrame('postStrokeFrameMs');
      live().onTraceEnd?.();
      document.body.classList.remove('paint-cursor');
    };

    const finish = () => {
      if (!paintingRef.current) return;
      paintingRef.current = false;
      endPendingRef.current = true;
      // Whatever is still queued is stamped by the next frames (the "tail" of a
      // fast stroke finishes painting right after the pointer is released).
      if (stampQueueRef.current.length <= queueHeadRef.current) {
        endPendingRef.current = false;
        finishStrokeNow();
      }
    };

    dom.addEventListener('pointerdown', onPointerDown);
    dom.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    const queue = stampQueueRef.current;
    return () => {
      drainRef.current = null;
      queue.length = 0;
      queueHeadRef.current = 0;
      endPendingRef.current = false;
      finish();
      dom.removeEventListener('pointerdown', onPointerDown);
      dom.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
    };
  }, [active, camera, gl, object, surfaces]);

  return null;
}
