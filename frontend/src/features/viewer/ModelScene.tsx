import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { brushPerf } from '../paint/perf';
import { Grid, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import { useEffect, useRef, type MutableRefObject } from 'react';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { disposeSceneObject } from './scene-dispose';
import { SurfacePaintController } from '../paint/SurfacePaintController';
import type { DabSamples, PaintShapeMode } from '../paint/surface-dab';
import type { TraceSample } from '../paint/diagnostics';
import type { PaintSurfaces } from '../paint/surface';
import type { Vec2 } from '../paint/surface-stroke';

/**
 * The 3D canvas for /spa/models/:id (step 3c.3).
 *
 * Deliberate scope: hemisphere + directional light (no shadows, no
 * Environment/HDR — those pull CDN assets), an infinite grid toggle,
 * OrbitControls with a resettable state, and the camera fit to the model's
 * bounding box on the first frame.
 *
 * Testing hooks (documented for the e2e suite):
 * - the wrapper div gets data-viewer-drawn="true" once a frame is rendered
 *   that actually differs from the background (pixel check, not a guess);
 * - data-viewer-geometries mirrors renderer.info.memory.geometries so the
 *   leak test can assert the count does not grow across visits.
 */

// Same color as --bg / --viewer-bg (tokens.css, ADR 0022): the canvas blends
// into the page instead of showing a rectangular "stage".
const BACKGROUND = new THREE.Color('#0d0d12');

interface ModelSceneProps {
  object: THREE.Object3D;
  showGrid: boolean;
  controlsRef: MutableRefObject<OrbitControlsImpl | null>;
  wrapperRef: MutableRefObject<HTMLDivElement | null>;
  onContextLost: () => void;
  /** Paint mode (step 6.5a / 6.5c-3b): surface-space controller + damped camera. */
  paint?: {
    active: boolean;
    surfaces: { current: PaintSurfaces | null };
    screenRadiusPx: number;
    fallbackTexelRadius: number;
    onBeginStroke: (materialIndex: number) => void;
    onDab: (materialIndex: number, texel: Vec2, texelRadius: number) => void;
    onDabShaped: (materialIndex: number, samples: DabSamples) => void;
    /** GPU prototype dab (step 6.5f, `?paintGpu=1`). */
    onDabTriangles: (
      materialIndex: number,
      triangles: Parameters<PaintSurfaces['list'][number]['dabGpu']>[0],
      options: Parameters<PaintSurfaces['list'][number]['dabGpu']>[1],
    ) => boolean;
    brushColor: string;
    brushOpacity: number;
    erase: boolean;
    onEndStroke: () => void;
    hardness: number;
    shapeMode: PaintShapeMode;
    onTraceStart: (viewport: { width: number; height: number }) => void;
    onTraceSample: (trace: TraceSample) => void;
    onTraceEnd: () => void;
  };
}

export function ModelScene({
  object,
  showGrid,
  controlsRef,
  wrapperRef,
  onContextLost,
  paint,
}: ModelSceneProps) {
  return (
    <Canvas
      camera={{ fov: 45, near: 0.01, far: 1000, position: [1.2, 0.8, 1.2] }}
      gl={{ antialias: true, powerPreference: 'high-performance' }}
      onCreated={({ gl, scene }) => {
        scene.background = BACKGROUND;
        gl.domElement.addEventListener('webglcontextlost', (event) => {
          // We handle the lost context ourselves (overlay + scene reload);
          // do not let the browser tear it down behind our back.
          event.preventDefault();
          onContextLost();
        });
      }}
    >
      <hemisphereLight args={['#bfd4ff', '#3a3222', 0.9]} />
      <directionalLight position={[5, 10, 7]} intensity={1.6} />
      <directionalLight position={[-6, -4, -5]} intensity={0.4} />
      {showGrid && (
        <Grid
          infiniteGrid
          cellSize={0.25}
          sectionSize={1}
          cellColor="#3c3c4e"
          sectionColor="#585870"
          fadeDistance={40}
          fadeStrength={1}
        />
      )}
      <CameraFit object={object} controlsRef={controlsRef} />
      <RenderStatsProbe />
      <SceneProbe wrapperRef={wrapperRef} />
      <DisposeOnUnmount object={object} />
      <primitive object={object} />
      {paint && (
        <SurfacePaintController
          active={paint.active}
          object={object}
          surfaces={paint.surfaces}
          screenRadiusPx={paint.screenRadiusPx}
          fallbackTexelRadius={paint.fallbackTexelRadius}
          hardness={paint.hardness}
          shapeMode={paint.shapeMode}
          onBeginStroke={paint.onBeginStroke}
          onDab={paint.onDab}
          onDabShaped={paint.onDabShaped}
          onDabTriangles={paint.onDabTriangles}
          brushColor={paint.brushColor}
          brushOpacity={paint.brushOpacity}
          erase={paint.erase}
          onEndStroke={paint.onEndStroke}
          onTraceStart={paint.onTraceStart}
          onTraceSample={paint.onTraceSample}
          onTraceEnd={paint.onTraceEnd}
        />
      )}
      <OrbitControls
        ref={controlsRef}
        makeDefault
        enableDamping
        dampingFactor={0.08}
        // Painting owns the left button; the camera keeps right/middle/Alt.
        enabled
        mouseButtons={
          paint?.active
            ? { LEFT: undefined, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE }
            : undefined
        }
      />
    </Canvas>
  );
}

/**
 * Fits the camera and the controls target to the model's bounding box.
 * Runs on the first frame (not in an effect) so the OrbitControls ref is
 * guaranteed to be mounted by then.
 */
function CameraFit({
  object,
  controlsRef,
}: {
  object: THREE.Object3D;
  controlsRef: MutableRefObject<OrbitControlsImpl | null>;
}) {
  const { camera } = useThree();
  const fittedFor = useRef<THREE.Object3D | null>(null);

  /* eslint-disable react-hooks/immutability -- the three.js camera and
   * OrbitControls state are external systems; fitting the camera once per
   * model is imperative by design (useFrame runs outside React render). */
  useFrame(() => {
    if (fittedFor.current === object) {
      return;
    }
    fittedFor.current = object;

    const box = new THREE.Box3().setFromObject(object);
    if (box.isEmpty()) {
      return;
    }
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z) || 1;

    const perspective = camera as THREE.PerspectiveCamera;
    const distance = ((maxDim / (2 * Math.tan((perspective.fov * Math.PI) / 360))) as number) * 1.6;
    perspective.near = Math.max(maxDim / 1000, 0.0001);
    perspective.far = maxDim * 100;
    perspective.position
      .copy(center)
      .add(new THREE.Vector3(1, 0.45, 1).normalize().multiplyScalar(distance));
    perspective.updateProjectionMatrix();

    const controls = controlsRef.current;
    if (controls) {
      controls.target.copy(center);
      controls.update();
      controls.saveState();
    }
  });
  /* eslint-enable react-hooks/immutability */

  return null;
}

/**
 * Per-frame probe (step 3c.4: no preserveDrawingBuffer):
 * - mirrors renderer.info.memory.geometries into the wrapper's
 *   data-viewer-geometries attribute (leak test);
 * - sets data-viewer-drawn once a rendered frame actually differs from the
 *   background color.
 *
 * The pixel check must read the back buffer BEFORE the browser composites
 * it: with preserveDrawingBuffer: false the buffer is cleared right after
 * present, so sampling it in a separate effect/rAF would read an empty
 * buffer. The probe therefore takes over the render loop (positive
 * priority: r3f skips its own gl.render while any subscriber has a
 * positive priority, and subscribers run in ascending priority order, so
 * the camera/controls updates at priority 0 happen first). It renders the
 * frame itself and reads the pixels in the same tick. From that point on it
 * keeps doing the equivalent manual render — exactly what r3f's internal
 * loop would do.
 */
/**
 * Step 6.5e: per-frame renderer load for the brush measurement (only reads
 * counters that `renderer.info` already keeps; zero work when paintDebug is off).
 */
function RenderStatsProbe() {
  useFrame((state) => {
    if (!brushPerf.enabled) return;
    const info = state.gl.info.render;
    brushPerf.count('drawCalls', info.calls);
    brushPerf.count('triangles', info.triangles);
    brushPerf.count('renderFrames');
  });
  return null;
}

function SceneProbe({ wrapperRef }: { wrapperRef: MutableRefObject<HTMLDivElement | null> }) {
  const drawn = useRef(false);

  useFrame((state) => {
    state.gl.render(state.scene, state.camera);

    const wrapper = wrapperRef.current;
    const geometries = String(state.gl.info.memory.geometries);
    if (wrapper && wrapper.dataset.viewerGeometries !== geometries) {
      wrapper.dataset.viewerGeometries = geometries;
    }
    if (drawn.current || !wrapper) {
      return;
    }

    const canvas = state.gl.domElement;
    const width = canvas.width;
    const height = canvas.height;
    if (!width || !height) {
      return;
    }
    const context = state.gl.getContext();
    const region = 9;
    const pixels = new Uint8Array(region * region * 4);
    context.readPixels(
      Math.floor((width - region) / 2),
      Math.floor((height - region) / 2),
      region,
      region,
      context.RGBA,
      context.UNSIGNED_BYTE,
      pixels,
    );
    for (let i = 0; i < pixels.length; i += 4) {
      if (
        Math.abs(pixels[i] / 255 - BACKGROUND.r) > 0.03 ||
        Math.abs(pixels[i + 1] / 255 - BACKGROUND.g) > 0.03 ||
        Math.abs(pixels[i + 2] / 255 - BACKGROUND.b) > 0.03
      ) {
        drawn.current = true;
        wrapper.setAttribute('data-viewer-drawn', 'true');
        return;
      }
    }
  }, 1);

  return null;
}

/** Releases the model's GPU resources when it is replaced or unmounted. */
function DisposeOnUnmount({ object }: { object: THREE.Object3D }) {
  useEffect(() => {
    return () => {
      disposeSceneObject(object);
    };
  }, [object]);
  return null;
}
