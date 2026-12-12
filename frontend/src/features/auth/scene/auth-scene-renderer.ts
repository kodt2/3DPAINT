/**
 * Three.js renderer for the auth screen's floating object (step 3c.7b-4,
 * PORT_PLAN §4). A faithful port of the legacy `wwwroot/js/auth-visuals.js`:
 * the same camera, lights, anchor, material stages and pointer parallax, with
 * the bugs of the original fixed (no leaked listeners/rAF after a route
 * change, frame-rate independent motion, every GPU resource disposed).
 *
 * This module is imported ONLY from the lazy `AuthScene.tsx` chunk: three.js
 * must not end up in the initial bundle (PORT_PLAN §5).
 *
 * Deviations from the legacy implementation, all deliberate:
 * - the material/light table is data (MATERIAL_STAGES) instead of a
 *   copy-pasted switch;
 * - rotation and parallax are time-based (the legacy per-frame constants ran
 *   twice as fast on a 120 Hz display);
 * - the legacy hover-blur pulse on the canvas is gone: a CSS blur over a
 *   WebGL canvas costs a full-viewport composite each frame, and the design
 *   system keeps a strict backdrop-filter budget (auth.css, ADR 0022);
 * - the legacy assigned the three point lights through one variable, so only
 *   the LAST one received the per-stage intensity while the other two stayed
 *   at 100. That accident is part of the old look (measured against
 *   docs/screenshots/legacy/legacy-auth-login-1280.png: dropping all three to
 *   the stage intensity loses the specular highlights), so it is preserved —
 *   here it is written down instead of hidden in a reused variable. The
 *   remaining brightness difference to the legacy frame is small and was left
 *   alone on purpose: the object is a dark, subtle decoration in the original
 *   design too (same region, same measurement: p90 25 here vs 40 in the old
 *   frame; a x2 light boost overshoots the mid-tones, see ADR 0022
 *   "Поправка 3c.7b-4").
 */
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { disposeSceneObject } from '../../viewer/scene-dispose';
import { AUTH_MODEL_VERSION } from '../../../generated/auth-model-version';

/**
 * The optimized asset (see scripts/optimize-auth-object.mjs). The query is a
 * content hash: /assets/** is served immutable, so a regenerated model must
 * look like a different URL — and the constant is regenerated with the file
 * (`npm run optimize:auth-object`, checked by `--check` in make verify).
 */
export const AUTH_MODEL_URL = `/assets/models/auth-object.glb?v=${AUTH_MODEL_VERSION}`;

/**
 * What the form tells the scene. `filled` is the number of non-empty fields
 * of the register form (0..4); the value drives the material stages below.
 */
export interface AuthVisualStage {
  mode: 'login' | 'register';
  filled: number;
}

const FALLBACK_COLOR = 0x00f0ff;
const FALLBACK_EMISSIVE = 0x042730;

/** Legacy `syncVisualProgress` table: colour/lighting per form progress. */
interface MaterialStage {
  readonly wireframe: boolean;
  readonly color: number;
  readonly roughness: number;
  readonly metalness: number;
  readonly emissive: number;
  readonly keyIntensity: number;
  readonly fillIntensity: number;
  readonly coloredLights: boolean;
  /**
   * Weight of the RoomEnvironment reflection (3c.7b-4a). Low for the flat
   * stages (wireframe, clay), high where the object is polished: the whole
   * point is that the metal stage shows its form instead of a silhouette.
   */
  readonly envIntensity: number;
}

const LOGIN_STAGE: MaterialStage = {
  wireframe: false,
  color: 0xd8dbef,
  roughness: 0.22,
  metalness: 0.9,
  emissive: 0x1f0a3f,
  keyIntensity: 41,
  fillIntensity: 37,
  coloredLights: true,
  envIntensity: 0.5,
};

const REGISTER_STAGES: readonly MaterialStage[] = [
  // Empty form: a neon wireframe.
  {
    wireframe: true,
    color: FALLBACK_COLOR,
    roughness: 1,
    metalness: 0,
    emissive: FALLBACK_COLOR,
    keyIntensity: 23,
    fillIntensity: 17,
    coloredLights: false,
    envIntensity: 0.06,
  },
  // One field: matte clay.
  {
    wireframe: false,
    color: 0x7a7a7a,
    roughness: 1,
    metalness: 0,
    emissive: 0x000000,
    keyIntensity: 29,
    fillIntensity: 23,
    coloredLights: false,
    envIntensity: 0.12,
  },
  // Two fields: the first coat of colour.
  {
    wireframe: false,
    color: 0x3498db,
    roughness: 1,
    metalness: 0,
    emissive: FALLBACK_EMISSIVE,
    keyIntensity: 29,
    fillIntensity: 23,
    coloredLights: false,
    envIntensity: 0.25,
  },
  // Three fields: the coloured lights come back.
  {
    wireframe: false,
    color: 0x3498db,
    roughness: 1,
    metalness: 0,
    emissive: FALLBACK_EMISSIVE,
    keyIntensity: 34,
    fillIntensity: 29,
    coloredLights: true,
    envIntensity: 0.25,
  },
  // Ready to submit: the polished login look.
  LOGIN_STAGE,
];

export function materialStage(stage: AuthVisualStage): MaterialStage {
  if (stage.mode === 'login') return LOGIN_STAGE;
  const index = Math.max(0, Math.min(REGISTER_STAGES.length - 1, Math.floor(stage.filled)));
  return REGISTER_STAGES[index];
}

/** Legacy light/camera setup (`init3D`). */
const CAMERA_FOV = 55;
const CAMERA_Z = 7.3;
/**
 * Model placement (3c.7b-4b): the reference frame
 * (docs/screenshots/legacy/legacy-auth-login-1280.png) is the source of truth —
 * a large object in the upper half of the visual column, above the hero copy
 * that sits at the very bottom of the screen. Measured on that frame: the model
 * bbox is x 0.216..0.732 and y 0.140..0.652 of the visual column, centre
 * (0.474, 0.396). The anchors below reproduce it (see the table in ADR 0022
 * "Поправка 3c.7b-4b": reference vs. new, ±10 % tolerance).
 */
const ANCHOR_NDC_X = -0.115;
const ANCHOR_Y = -1.06;
const MODEL_SCALE = 8.6;
const KEY_LIGHTS: readonly [number, number, number][] = [
  [4, 3, 5],
  [4, 3, 3],
  [4, 3, 7],
];
const KEY_LIGHT_COLOR = 0xa358e8;
/** The two lights the legacy never touched: intensity 100, distance 25. */
const KEY_LIGHT_BASE_INTENSITY = 115; // legacy 100 x1.15 (3c.7b-4a: measured, not doubled)
/** The only key light whose intensity the legacy varied per stage. */
const KEY_LIGHT_STAGE_INDEX = 2;
const FILL_LIGHT_COLOR = 0xf0f0ff;
const WHITE = 0xffffff;

/** ~6 deg/s, frame-rate independent. */
/**
 * The reference frame shows the object at a slight three-quarter turn; starting
 * at 0 and spinning from there would reproduce the *shape* only by accident.
 * This phase was measured against the reference (h/w 1.07 vs 1.035 there) and
 * the slow spin continues from it.
 */
const MODEL_INITIAL_ROTATION_Y = 0.65;
const ROTATION_SPEED = 0.06;
const PARALLAX_X = 0.22;
const PARALLAX_Y = 0.18;
/** Legacy damping was 0.06 per frame at 60 fps. */
const PARALLAX_DAMPING = 3.7;

export interface AuthSceneRendererOptions {
  /**
   * Called once per rendered frame with a monotonic timestamp before the
   * draw. The quality manager owns the policy; the renderer only reports
   * facts (PORT_PLAN §4.1).
   */
  onFrame?: (nowMs: number) => void;
  /** The WebGL context died: the caller must switch to the still image. */
  onContextLost?: () => void;
  /** The GLB failed to load: the wireframe icosahedron stays visible. */
  onError?: () => void;
  /** Desktop parallax (disabled on touch devices). */
  parallax?: boolean;
  modelUrl?: string;
}

/**
 * Owns the canvas, the rAF loop and every GPU resource of the auth scene.
 * The caller decides WHEN to render (quality manager); the renderer only
 * reports frame statistics.
 */
export class AuthSceneRenderer {
  private readonly host: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly options: AuthSceneRendererOptions;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly pivot = new THREE.Group();
  private readonly keyLights: THREE.PointLight[] = [];
  private readonly fillLight: THREE.PointLight;
  private readonly rimLight: THREE.DirectionalLight;
  private readonly ambient: THREE.AmbientLight;
  private readonly owned: { dispose(): void }[] = [];
  private readonly environmentTarget: THREE.WebGLRenderTarget;
  private fallbackMesh: THREE.Mesh | null = null;

  private model: THREE.Object3D | null = null;
  private loaded = false;
  private stage: AuthVisualStage = { mode: 'login', filled: 0 };

  private disposed = false;
  private anchorX = 0;
  private anchorY = ANCHOR_Y;
  private raf = 0;
  private running = false;
  private lastFrameMs = 0;
  private pointerX = 0;
  private pointerY = 0;
  private parallaxX = 0;
  private parallaxY = 0;

  constructor(host: HTMLElement, options: AuthSceneRendererOptions = {}) {
    this.host = host;
    this.options = options;

    // The canvas is created here, not by React: `dispose()` loses the WebGL
    // context on purpose, and a canvas whose context was lost cannot be
    // reused. Owning the node means every renderer instance (including the
    // double mount React StrictMode performs in development) gets a fresh
    // canvas.
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'auth-scene-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.host.appendChild(this.canvas);

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setClearAlpha(0);

    // Environment lighting (3c.7b-4a): RoomEnvironment is a procedural scene
    // shipped with three (no asset files, no external requests), pre-filtered
    // through PMREM once. It is the only light source that makes a metalness
    // 0.9 material show its form; the per-stage weight is envIntensity.
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    this.environmentTarget = pmrem.fromScene(room, 0.04);
    room.dispose();
    pmrem.dispose();
    this.scene.environment = this.environmentTarget.texture;

    this.camera = new THREE.PerspectiveCamera(CAMERA_FOV, 1, 0.1, 100);
    this.camera.position.set(0, 0, CAMERA_Z);

    this.scene.add(this.pivot);
    // The legacy scene always had the wireframe icosahedron underneath; it
    // stays visible until the GLB arrives and remains the safety net if the
    // download fails.
    this.pivot.add(this.createFallback());

    for (const [x, y, z] of KEY_LIGHTS) {
      const light = new THREE.PointLight(KEY_LIGHT_COLOR, KEY_LIGHT_BASE_INTENSITY, 25);
      light.position.set(x, y, z);
      this.keyLights.push(light);
      this.scene.add(light);
    }
    this.fillLight = new THREE.PointLight(FILL_LIGHT_COLOR, 50, 25);
    this.fillLight.position.set(-4, -2, 4);
    this.scene.add(this.fillLight);

    this.rimLight = new THREE.DirectionalLight(WHITE, 0.45);
    this.rimLight.position.set(-2, 1, -3);
    this.scene.add(this.rimLight);

    this.ambient = new THREE.AmbientLight(WHITE, 0.25);
    this.scene.add(this.ambient);

    this.canvas.addEventListener('webglcontextlost', this.handleContextLost);
    if (this.options.parallax) {
      window.addEventListener('pointermove', this.handlePointerMove, { passive: true });
    }
    window.addEventListener('resize', this.handleResize);

    this.resize();
    this.applyStage();
  }

  /** Loads the optimized GLB; the wireframe fallback stays on failure. */
  load(url: string = this.options.modelUrl ?? AUTH_MODEL_URL): void {
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    loader.load(
      url,
      (gltf) => {
        if (this.disposed) {
          // The route changed while the GLB was in flight: free immediately.
          disposeSceneObject(gltf.scene);
          return;
        }
        const model = gltf.scene;
        model.scale.setScalar(MODEL_SCALE);
        model.rotation.y = MODEL_INITIAL_ROTATION_Y;
        model.traverse((child) => {
          const mesh = child as THREE.Mesh;
          if (!mesh.isMesh) return;
          const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          // Materials are cloned: the same GLB instance may be shared with a
          // future route, and the stages mutate colour/roughness/wireframe.
          mesh.material = Array.isArray(mesh.material)
            ? materials.map((material) => material.clone())
            : materials[0].clone();
          for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
            if (material instanceof THREE.MeshStandardMaterial) {
              material.emissive.setHex(FALLBACK_EMISSIVE);
              material.emissiveIntensity = 0.45;
            }
          }
        });

        this.removeFallback();
        this.model = model;
        this.loaded = true;
        this.pivot.add(model);
        this.applyStage();
        this.updateAnchor();
      },
      undefined,
      () => {
        // Keep the wireframe icosahedron: the screen must never look broken.
        this.options.onError?.();
      },
    );
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  setStage(stage: AuthVisualStage): void {
    this.stage = stage;
    this.applyStage();
  }

  /** DPR decided by the quality manager (0 means "do not render"). */
  setDpr(dpr: number): void {
    this.renderer.setPixelRatio(Math.max(1, dpr));
    this.resize();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastFrameMs = 0;
    this.raf = requestAnimationFrame(this.tick);
  }

  stop(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** Renders a single frame (used for the still-image capture and tests). */
  renderOnce(): void {
    this.renderer.render(this.scene, this.camera);
  }

  resize(): void {
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.updateAnchor();
  }

  /**
   * Live GPU counters (three.js) plus whether the real GLB is in the scene —
   * the e2e diagnostics read these (a wireframe fallback must never pass as
   * success).
   */
  getResourceStats(): {
    loaded: boolean;
    geometries: number;
    textures: number;
    programs: number;
  } {
    const { memory, programs } = this.renderer.info;
    return {
      loaded: this.loaded,
      geometries: memory.geometries,
      textures: memory.textures,
      programs: programs?.length ?? 0,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost);
    window.removeEventListener('pointermove', this.handlePointerMove);
    window.removeEventListener('resize', this.handleResize);

    this.removeFallback();
    if (this.model) {
      disposeSceneObject(this.model);
      this.pivot.remove(this.model);
      this.model = null;
    }
    for (const owned of this.owned.splice(0)) owned.dispose();
    for (const light of this.keyLights) light.dispose();
    this.keyLights.length = 0;
    this.fillLight.dispose();
    this.rimLight.dispose();
    this.ambient.dispose();

    this.scene.environment = null;
    this.environmentTarget.dispose();
    this.renderer.dispose();
    // Free the context immediately instead of waiting for GC: a leaked
    // context keeps the GPU memory of the whole scene alive, and browsers
    // cap the number of live contexts per page (an e2e run visits the screen
    // a dozen times).
    this.renderer.forceContextLoss();
    this.canvas.remove();
  }

  private createFallback(): THREE.Mesh {
    const geometry = new THREE.IcosahedronGeometry(1.8, 4);
    const material = new THREE.MeshStandardMaterial({
      color: FALLBACK_COLOR,
      roughness: 0.7,
      metalness: 0.15,
      wireframe: true,
      emissive: FALLBACK_EMISSIVE,
      emissiveIntensity: 0.7,
    });
    this.owned.push(geometry, material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'auth-scene-fallback';
    this.fallbackMesh = mesh;
    return mesh;
  }

  private removeFallback(): void {
    for (const child of [...this.pivot.children]) {
      if (child.name === 'auth-scene-fallback') {
        this.pivot.remove(child);
        disposeSceneObject(child);
      }
    }
  }

  private applyStage(): void {
    const stage = materialStage(this.stage);
    const fallbackMaterial = this.fallbackMesh?.material;
    if (fallbackMaterial instanceof THREE.MeshStandardMaterial) {
      fallbackMaterial.envMapIntensity = stage.envIntensity;
    }
    const target = this.model ?? null;

    if (target) {
      target.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh) return;
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const material of materials) {
          if (!(material instanceof THREE.MeshStandardMaterial)) continue;
          material.wireframe = stage.wireframe;
          material.color.setHex(stage.color);
          material.roughness = stage.roughness;
          material.metalness = stage.metalness;
          material.emissive.setHex(stage.emissive);
          material.envMapIntensity = stage.envIntensity;
          material.needsUpdate = true;
        }
      });
    }

    const keyColor = stage.coloredLights ? KEY_LIGHT_COLOR : WHITE;
    const fillColor = stage.coloredLights ? FILL_LIGHT_COLOR : WHITE;
    for (const [index, light] of this.keyLights.entries()) {
      light.color.setHex(keyColor);
      light.intensity =
        index === KEY_LIGHT_STAGE_INDEX ? stage.keyIntensity : KEY_LIGHT_BASE_INTENSITY;
    }
    this.fillLight.color.setHex(fillColor);
    this.fillLight.intensity = stage.fillIntensity;
  }

  /**
   * Placement per layout (3c.7b-4b). The reference geometry is defined for the
    * desktop split layout (a 60 %-wide column, aspect ~0.96). The other two
    * layouts give the scene a different box, so the object is scaled to fit it
    * instead of being cropped:
    *  - phones (aspect < 0.85): a smaller object in the upper band, behind/above
    *    the card, centred horizontally — the card owns the screen there;
    *  - the 769–1024 px single-column layout (aspect > 2.2): a short wide band
    *    (40 vh), so the object shrinks to roughly half.
    */
  private updateAnchor(): void {
    const halfFov = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const viewHalfWidth = Math.tan(halfFov) * CAMERA_Z * this.camera.aspect;
    const aspect = this.camera.aspect;
    const narrow = aspect < 0.85;
    const shortBand = aspect > 2.2;

    if (narrow) {
      this.pivot.scale.setScalar(0.5);
      this.anchorX = 0;
      this.anchorY = 1.15;
      return;
    }
    if (shortBand) {
      // The tablet layout gives the scene a wide, short band above the card;
      // keep the object in the upper part so the hero copy keeps its line.
      this.pivot.scale.setScalar(0.6);
      this.anchorX = 0;
      this.anchorY = 0.95;
      return;
    }
    this.pivot.scale.setScalar(1);
    this.anchorX = ANCHOR_NDC_X * viewHalfWidth;
    this.anchorY = ANCHOR_Y;
  }

  private readonly handleResize = (): void => this.resize();

  private readonly handlePointerMove = (event: PointerEvent): void => {
    this.pointerX = (event.clientX / window.innerWidth) * 2 - 1;
    this.pointerY = -((event.clientY / window.innerHeight) * 2 - 1);
  };

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.stop();
    this.options.onContextLost?.();
  };

  private readonly tick = (nowMs: number): void => {
    if (!this.running || this.disposed) return;
    this.raf = requestAnimationFrame(this.tick);

    const delta = this.lastFrameMs === 0 ? 1 / 60 : Math.min((nowMs - this.lastFrameMs) / 1000, 0.1);
    this.lastFrameMs = nowMs;

    if (this.model) this.model.rotation.y += ROTATION_SPEED * delta;

    if (this.options.parallax) {
      const damping = 1 - Math.exp(-PARALLAX_DAMPING * delta);
      this.parallaxX += (this.pointerX - this.parallaxX) * damping;
      this.parallaxY += (this.pointerY - this.parallaxY) * damping;
      for (const [index, light] of this.keyLights.entries()) {
        light.position.x = KEY_LIGHTS[index][0] + this.parallaxX * 2;
        light.position.y = KEY_LIGHTS[index][1] + this.parallaxY * 1.5;
      }
      this.fillLight.position.x = -4 - this.parallaxX * 2;
      this.rimLight.position.y = 1 + this.parallaxY * 0.7;
    }

    this.pivot.position.x = this.anchorX + this.parallaxX * PARALLAX_X;
    this.pivot.position.y = this.anchorY + this.parallaxY * PARALLAX_Y;

    this.options.onFrame?.(nowMs);
    this.renderer.render(this.scene, this.camera);
  };
}
