import * as THREE from 'three';
import type { TriangleSample } from './surface-dab';
import { brushPerf } from './perf';

/**
 * GPU dab prototype — variant C (step 6.5f, `?paintGpu=1`, NOT the default).
 *
 * Why: the measured cost of a dab on the CPU grows with the brush AREA. At a
 * 128 px radius a Mario dab rasterises ~316 000 texels (15 ms p95) and a
 * Spider-Man dab ~506 000 (43 ms p95) — far past the 8 ms per-dab target, and
 * unlike the frame cost it does not get faster on a real GPU, because it never
 * uses the GPU at all.
 *
 * What it does, per dab:
 *   1. the candidate triangles (already gathered for the spherical dab) are
 *      drawn into a UV-space render target with `gl_Position = uv * 2 - 1` and a
 *      fragment shader that interpolates the WORLD position and turns the
 *      distance to the brush centre into coverage (the same smoothstep as the
 *      CPU path). Coverage is accumulated with `blendEquation(MAX)`, which is
 *      exactly "a texel of this stroke is painted as much as the strongest dab
 *      that covered it" — the CPU engine's stroke mask;
 *   2. once per frame the stroke mask is composited over the stroke's base
 *      snapshot into the paint texture (ping-pong between two render targets),
 *      so the user sees the stroke live without a single `readPixels`;
 *   3. at the end of the stroke the result is read back ONCE into the CPU
 *      buffer, which keeps save/undo/redo, the PNG export and the partial
 *      upload machinery working unchanged.
 *
 * Known limitations (deliberate, documented in ADR 0010 поправка 6.5f):
 *   - coverage is 8-bit (RGBA8 target), the CPU path is float;
 *   - the whole canvas is composited per frame while a stroke is live (cheap on
 *     a GPU, expensive on SwiftShader, so the CI numbers are pessimistic);
 *   - no MSAA, so texel-centre coverage is computed per fragment without
 *     supersampling (same as the CPU path);
 *   - WebGL2 is required (`MAX` blend equation works on WebGL1 too, but the
 *     targets and the readback path are simpler to reason about on 2).
 */

export interface GpuDabOptions {
  center: { x: number; y: number; z: number };
  worldRadius: number;
  hardness: number;
}

const DAB_VERTEX_SHADER = /* glsl */ `
  attribute vec2 uv;
  attribute vec3 world;
  varying vec3 vWorld;

  void main() {
    vWorld = world;
    // The triangle is rasterised in UV space: texel (x, y) comes from uv
    // (x / width, y / height), the same grid the CPU rasteriser walks.
    gl_Position = vec4(uv.x * 2.0 - 1.0, uv.y * 2.0 - 1.0, 0.0, 1.0);
  }
`;

const DAB_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  uniform vec3 uCenter;
  uniform float uRadius;
  uniform float uInner;
  varying vec3 vWorld;

  void main() {
    float distanceToCenter = length(vWorld - uCenter);
    // Same curve as the CPU path: 1 inside inner, 0 at radius.
    float coverage = 1.0 - smoothstep(uInner, uRadius, distanceToCenter);
    if (coverage <= 0.0) discard;
    gl_FragColor = vec4(coverage, coverage, coverage, 1.0);
  }
`;

const COMPOSITE_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const COMPOSITE_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  uniform sampler2D uPaint;
  uniform sampler2D uBase;
  uniform sampler2D uMask;
  uniform vec3 uColor;
  uniform float uOpacity;
  uniform bool uErase;
  varying vec2 vUv;

  void main() {
    vec4 paint = texture2D(uPaint, vUv);
    if (uErase) {
      vec4 base = texture2D(uBase, vUv);
      float coverage = texture2D(uMask, vUv).r * uOpacity;
      gl_FragColor = vec4(mix(paint.rgb, base.rgb, coverage), paint.a);
    } else {
      float coverage = texture2D(uMask, vUv).r * uOpacity;
      gl_FragColor = vec4(mix(paint.rgb, uColor, coverage), 1.0);
    }
  }
`;

export class GpuPaintTarget {
  readonly texture: THREE.Texture;
  readonly supported: boolean;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly width: number;
  private readonly height: number;
  private readonly mask: THREE.WebGLRenderTarget;
  /**
   * The authoritative paint target. It is never ping-ponged: the composite pass
   * renders into `scratch` and the result is copied back, so the material's map
   * (and `readPixels`) always see the same texture.
   */
  private readonly paint: THREE.WebGLRenderTarget;
  private readonly scratch: THREE.WebGLRenderTarget;
  private readonly base: THREE.WebGLRenderTarget;
  private readonly dabScene: THREE.Scene;
  private readonly dabMaterial: THREE.ShaderMaterial;
  private readonly dabGeometry: THREE.BufferGeometry;
  private readonly dabPositions: Float32Array;
  private readonly dabUvs: Float32Array;
  private readonly dabVertices: number;
  private readonly compositeScene: THREE.Scene;
  private readonly compositeMaterial: THREE.ShaderMaterial;
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private compositeDirty = false;
  private disposed = false;

  constructor(
    renderer: THREE.WebGLRenderer,
    width: number,
    height: number,
    initialPixels: Uint8ClampedArray,
    maxTriangles = 60_000,
  ) {
    this.renderer = renderer;
    this.width = width;
    this.height = height;
    this.supported =
      typeof WebGL2RenderingContext !== 'undefined' &&
      renderer.capabilities.isWebGL2 !== false &&
      renderer.capabilities.maxTextures >= 8;

    const target = (): THREE.WebGLRenderTarget =>
      new THREE.WebGLRenderTarget(width, height, {
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        // Raw byte values: the paint buffer is sRGB-encoded already, and the
        // texture is sampled with `SRGBColorSpace` below, exactly like the
        // CanvasTexture the CPU path uses.
        colorSpace: THREE.NoColorSpace,
      });

    this.mask = target();
    this.base = target();
    this.paint = target();
    this.scratch = target();
    this.paint.texture.colorSpace = THREE.SRGBColorSpace;
    this.scratch.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture = this.paint.texture;

    this.dabVertices = maxTriangles * 3;
    this.dabPositions = new Float32Array(this.dabVertices * 3);
    this.dabUvs = new Float32Array(this.dabVertices * 2);
    this.dabGeometry = new THREE.BufferGeometry();
    this.dabGeometry.setAttribute(
      'world',
      new THREE.BufferAttribute(this.dabPositions, 3).setUsage(THREE.DynamicDrawUsage),
    );
    this.dabGeometry.setAttribute(
      'uv',
      new THREE.BufferAttribute(this.dabUvs, 2).setUsage(THREE.DynamicDrawUsage),
    );
    this.dabGeometry.setDrawRange(0, 0);
    this.dabMaterial = new THREE.ShaderMaterial({
      vertexShader: DAB_VERTEX_SHADER,
      fragmentShader: DAB_FRAGMENT_SHADER,
      uniforms: {
        uCenter: { value: new THREE.Vector3() },
        uRadius: { value: 1 },
        uInner: { value: 0.7 },
      },
      // Coverage accumulates as a maximum, which is the stroke mask the CPU
      // engine builds (`Math.max(mask, coverage)`) — a dab never paints the same
      // texel twice, so a slow stroke does not get darker than the brush.
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
    });
    this.dabScene = new THREE.Scene();
    this.dabScene.add(new THREE.Mesh(this.dabGeometry, this.dabMaterial));

    this.compositeMaterial = new THREE.ShaderMaterial({
      vertexShader: COMPOSITE_VERTEX_SHADER,
      fragmentShader: COMPOSITE_FRAGMENT_SHADER,
      uniforms: {
        uPaint: { value: null },
        uBase: { value: this.base.texture },
        uMask: { value: this.mask.texture },
        uColor: { value: new THREE.Color(1, 1, 1) },
        uOpacity: { value: 1 },
        uErase: { value: false },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.compositeScene = new THREE.Scene();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.compositeMaterial);
    quad.frustumCulled = false;
    this.compositeScene.add(quad);

    // Allocate every target BEFORE the first copy: three creates the GPU
    // storage of a render-target texture on `setRenderTarget`, and
    // `copyTextureToTexture` into a texture without storage fails silently
    // (measured: a perfectly black paint texture and a zero readback).
    const previousTarget = renderer.getRenderTarget();
    for (const target of [this.mask, this.base, this.paint, this.scratch]) {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, false, false);
    }
    renderer.setRenderTarget(previousTarget);

    this.uploadFromCpu(initialPixels);
  }

  /** Re-uploads the CPU truth (initial state, undo, redo, a kernel reload). */
  uploadFromCpu(pixels: Uint8ClampedArray): void {
    const data = new Uint8Array(pixels.length);
    data.set(pixels);
    const source = new THREE.DataTexture(
      data,
      this.width,
      this.height,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    source.flipY = false;
    source.colorSpace = THREE.NoColorSpace;
    source.needsUpdate = true;
    const previous = this.renderer.getRenderTarget();
    this.renderer.copyTextureToTexture(source, this.paint.texture, null, null);
    this.renderer.setRenderTarget(previous);
    source.dispose();
    this.compositeDirty = false;
  }

  /** Clears the stroke mask and remembers the pixels the stroke started from. */
  beginStroke(): void {
    const previous = this.renderer.getRenderTarget();
    this.renderer.copyTextureToTexture(this.paint.texture, this.base.texture, null, null);
    this.renderer.setRenderTarget(this.mask);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear(true, false, false);
    this.renderer.setRenderTarget(previous);
    this.compositeDirty = false;
  }

  /** Rasterises one dab into the stroke mask (UV space, max blending). */
  dab(triangles: TriangleSample[], options: GpuDabOptions): number {
    if (this.disposed || triangles.length === 0) return 0;
    const count = Math.min(triangles.length, this.dabVertices / 3);
    const positions = this.dabPositions;
    const uvs = this.dabUvs;
    let write = 0;
    for (let index = 0; index < count; index += 1) {
      const triangle = triangles[index]!;
      const corners: [typeof triangle.p0, typeof triangle.t0][] = [
        [triangle.p0, triangle.t0],
        [triangle.p1, triangle.t1],
        [triangle.p2, triangle.t2],
      ];
      for (const [world, uv] of corners) {
        positions[write * 3] = world.x;
        positions[write * 3 + 1] = world.y;
        positions[write * 3 + 2] = world.z;
        uvs[write * 2] = uv.x / this.width;
        uvs[write * 2 + 1] = uv.y / this.height;
        write += 1;
      }
    }
    this.dabGeometry.setDrawRange(0, write);
    (this.dabGeometry.getAttribute('world') as THREE.BufferAttribute).needsUpdate = true;
    (this.dabGeometry.getAttribute('uv') as THREE.BufferAttribute).needsUpdate = true;
    (this.dabGeometry.getAttribute('world') as THREE.BufferAttribute).addUpdateRange(0, write * 3);
    (this.dabGeometry.getAttribute('uv') as THREE.BufferAttribute).addUpdateRange(0, write * 2);

    const uniforms = this.dabMaterial.uniforms;
    (uniforms.uCenter!.value as THREE.Vector3).set(
      options.center.x,
      options.center.y,
      options.center.z,
    );
    uniforms.uRadius!.value = Math.max(1e-6, options.worldRadius);
    uniforms.uInner!.value =
      Math.max(1e-6, options.worldRadius) * Math.min(1, Math.max(0, options.hardness));

    const previous = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(this.mask);
    this.renderer.render(this.dabScene, this.camera);
    this.renderer.setRenderTarget(previous);
    this.compositeDirty = true;
    return count;
  }

  /** Composites the live stroke into the paint texture (once per frame). */
  composite(color: string, opacity: number, erase: boolean): void {
    if (this.disposed || !this.compositeDirty) return;
    const uniforms = this.compositeMaterial.uniforms;
    uniforms.uPaint!.value = this.paint.texture;
    (uniforms.uColor!.value as THREE.Color).set(color);
    uniforms.uOpacity!.value = Math.min(1, Math.max(0, opacity));
    uniforms.uErase!.value = erase;

    const previous = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(this.scratch);
    this.renderer.render(this.compositeScene, this.camera);
    brushPerf.count('gpuComposites');
    // Copy back: the paint texture is the one the material samples.
    this.renderer.copyTextureToTexture(this.scratch.texture, this.paint.texture, null, null);
    this.renderer.setRenderTarget(previous);
    this.compositeDirty = false;
  }

  /** Reads the paint texture back into the CPU buffer (once per stroke). */
  readPixels(target: Uint8ClampedArray): boolean {
    if (this.disposed) return false;
    this.composite('#ffffff', 1, false);
    const previous = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(this.paint);
    const buffer = new Uint8Array(this.width * this.height * 4);
    this.renderer.readRenderTargetPixels(this.paint, 0, 0, this.width, this.height, buffer);
    this.renderer.setRenderTarget(previous);
    target.set(buffer);
    let nonZero = 0;
    for (let index = 0; index < buffer.length; index += 4) {
      if (buffer[index] !== 0 || buffer[index + 1] !== 0 || buffer[index + 2] !== 0) nonZero += 1;
    }
    brushPerf.count('gpuReadbackNonZeroPx', nonZero);
    return true;
  }

  get hasPendingComposite(): boolean {
    return this.compositeDirty;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mask.dispose();
    this.base.dispose();
    this.paint.dispose();
    this.scratch.dispose();
    this.dabGeometry.dispose();
    this.dabMaterial.dispose();
    this.compositeMaterial.dispose();
    this.compositeScene.clear();
  }

}

/**
 * `?paintGpu=1` (or `localStorage.paintGpu = '1'`) turns the prototype on. It is
 * NOT the default: it has to pass the pixel-equivalence test on real models
 * first (ADR 0010 поправка 6.5f).
 */
export function gpuPaintEnabled(
  search: string = typeof window === 'undefined' ? '' : window.location.search,
): boolean {
  const param = new URLSearchParams(search).get('paintGpu');
  if (param === '1' || param === 'true') return true;
  if (param === '0' || param === 'false') return false;
  try {
    return window.localStorage.getItem('paintGpu') === '1';
  } catch {
    return false;
  }
}
