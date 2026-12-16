/**
 * Surface-space stroke maths (step 6.5c-3b, ADR 0010 amendment 6.5c-3b).
 *
 * Pure functions, free of React and DOM (only minimal 3D vector shapes), so
 * every rule is unit-testable in vitest:
 *
 *  - NEVER connect two UV points with a straight line in texture space; a
 *    stroke is a sequence of dabs produced from individual surface raycasts.
 *  - Sample in SCREEN space (step <= 25–35% of the screen brush radius).
 *  - Recursively subdivide a screen segment when the 3D distance between two
 *    adjacent surface hits exceeds ~0.5 * worldRadius (up to MAX_SUBDIV_DEPTH).
 *  - Treat a miss, a mesh/material change, a depth jump or a 3D jump larger
 *    than GAP_MULTIPLIER * worldRadius as a GAP: do not bridge it with dabs.
 *  - Convert the surface (world) brush radius to texels using the LOCAL UV/3D
 *    density of the hit triangle, clamped to [minTexelRadius, maxTexelRadius].
 */

export interface Vec2 {
  x: number;
  y: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Defaults tuned on synthetic seam/stretch models, Mario and Spider-Man. */
export const STROKE_DEFAULTS = {
  /** Screen sampling step as a fraction of the screen brush radius. */
  stepFraction: 0.3,
  /** Subdivide when adjacent 3D hits are farther than this * worldRadius. */
  subdivideThreshold: 0.5,
  /** Max recursive subdivision depth per screen segment (N = 6 -> up to 64x). */
  maxSubdivDepth: 6,
  /** Gap multiplier (k = 4): 3D jump or depth jump > k * worldRadius breaks. */
  gapMultiplier: 4.0,
  /** Hard clamps for local texel radius so degenerate UVs cannot blow up. */
  minTexelRadius: 0.5,
  maxTexelRadius: 256,
} as const;

export interface SurfaceHitSample {
  /** Hit position in world coordinates. */
  point: Vec3;
  /** Camera-to-hit distance (depth). */
  depth: number;
  /** Identity of the hit mesh (e.g. mesh.uuid). */
  meshId: string;
  /** glTF material index of the hit primitive/group. */
  materialIndex: number;
  /** Texel coordinates in the material's canvas. */
  texel: Vec2;
  /** Local brush radius in texels (from UV/3D density). */
  texelRadius: number;
  /** World brush radius at this hit depth. */
  worldRadius: number;
  /** Triangle index inside the geometry (diagnostics only). */
  faceIndex?: number;
  /** Raw sample UV before `KHR_texture_transform` (diagnostics only). */
  uv?: Vec2;
  /** `subdivided` samples were added by recursive subdivision (diagnostics). */
  source?: 'primary' | 'subdivided';
}

export function distance3(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/**
 * Triangle area in 3D world space using half the cross-product magnitude.
 */
export function triangleArea3D(a: Vec3, b: Vec3, c: Vec3): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const acx = c.x - a.x;
  const acy = c.y - a.y;
  const acz = c.z - a.z;
  const cx = aby * acz - abz * acy;
  const cy = abz * acx - abx * acz;
  const cz = abx * acy - aby * acx;
  return 0.5 * Math.hypot(cx, cy, cz);
}

/**
 * Triangle area in UV texel space (px²).
 */
export function triangleAreaUVPx(
  uvA: Vec2,
  uvB: Vec2,
  uvC: Vec2,
  width: number,
  height: number,
): number {
  const abx = (uvB.x - uvA.x) * width;
  const aby = (uvB.y - uvA.y) * height;
  const acx = (uvC.x - uvA.x) * width;
  const acy = (uvC.y - uvA.y) * height;
  return 0.5 * Math.abs(abx * acy - aby * acx);
}

/**
 * Local isotropic texel density (texels per world unit) of a triangle:
 * `sqrt(areaUV_px / area3D)`. Returns null for degenerate triangles.
 */
export function computeTriangleDensity(
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  uv0: Vec2,
  uv1: Vec2,
  uv2: Vec2,
  width: number,
  height: number,
): number | null {
  const area3 = triangleArea3D(p0, p1, p2);
  if (!(area3 > 1e-12) || !Number.isFinite(area3)) return null;
  const areaUv = triangleAreaUVPx(uv0, uv1, uv2, width, height);
  if (!(areaUv > 1e-9) || !Number.isFinite(areaUv)) return null;
  return Math.sqrt(areaUv / area3);
}

/**
 * Converts a world-space brush radius into a texel radius using the local
 * triangle density, clamped to `[minRadius, maxRadius]`.
 */
export function texelRadiusFromWorld(
  worldRadius: number,
  density: number | null,
  fallbackTexelRadius: number,
  minRadius: number = STROKE_DEFAULTS.minTexelRadius,
  maxRadius: number = STROKE_DEFAULTS.maxTexelRadius,
): number {
  const raw =
    density !== null && Number.isFinite(density) && density > 0
      ? worldRadius * density
      : fallbackTexelRadius;
  if (!Number.isFinite(raw)) {
    return Math.min(maxRadius, Math.max(minRadius, fallbackTexelRadius));
  }
  return Math.min(maxRadius, Math.max(minRadius, raw));
}

/**
 * Converts a screen-space brush radius (CSS px) to a world-space radius at a
 * given camera-to-hit depth for a perspective camera.
 */
export function worldRadiusFromScreen(
  screenRadiusPx: number,
  depth: number,
  fovRad: number,
  viewportHeightPx: number,
): number {
  if (!(viewportHeightPx > 0) || !(depth > 0) || !(fovRad > 0)) {
    return 0;
  }
  const worldHeightAtDepth = 2 * depth * Math.tan(fovRad / 2);
  return (screenRadiusPx / viewportHeightPx) * worldHeightAtDepth;
}

/**
 * Decides whether two consecutive surface hits must NOT be bridged.
 */
export function isStrokeGap(
  prev: SurfaceHitSample | null,
  next: SurfaceHitSample | null,
  gapMultiplier: number = STROKE_DEFAULTS.gapMultiplier,
): boolean {
  if (!prev || !next) return true;
  if (prev.meshId !== next.meshId) return true;
  if (prev.materialIndex !== next.materialIndex) return true;
  const radius = Math.max(1e-6, Math.min(prev.worldRadius, next.worldRadius));
  if (Math.abs(next.depth - prev.depth) > gapMultiplier * radius) return true;
  if (distance3(prev.point, next.point) > gapMultiplier * radius) return true;
  return false;
}

/**
 * Dab spacing as a fraction of the screen brush radius (step 6.5f).
 *
 * A fixed 0.3R means a large brush stamps far more dabs than it needs: the
 * dabs overlap by 70 % of the radius, which no one can see. The spacing grows
 * to 0.5R at 128 px and beyond — neighbouring dabs still overlap by half a
 * radius, so a stroke stays continuous (checked by the density test).
 */
export function stepFractionForRadius(screenRadiusPx: number): number {
  const base = STROKE_DEFAULTS.stepFraction;
  const max = 0.5;
  if (!(screenRadiusPx > 32)) return base;
  if (screenRadiusPx >= 128) return max;
  return base + ((max - base) * (screenRadiusPx - 32)) / (128 - 32);
}

export interface ScreenSampleOptions {
  screenRadiusPx: number;
  stepFraction?: number;
  subdivideThreshold?: number;
  maxSubdivDepth?: number;
  gapMultiplier?: number;
}

/**
 * Samples a screen-space segment `[from, to]` by raycasting each point and
 * recursively subdividing any sub-segment whose 3D hit distance exceeds
 * `subdivideThreshold * worldRadius` (unless it is a gap, which is never
 * bridged).
 *
 * Returns only the surface hits in traversal order, suitable for stamping
 * individual dabs without ever interpolating in UV space.
 */
export function sampleScreenSegment(
  fromScreen: Vec2,
  toScreen: Vec2,
  raycast: (screen: Vec2) => SurfaceHitSample | null,
  options: ScreenSampleOptions,
  firstHit?: SurfaceHitSample | null,
  lastHit?: SurfaceHitSample | null,
): SurfaceHitSample[] {
  const stepFraction = options.stepFraction ?? stepFractionForRadius(options.screenRadiusPx);
  const subdivideThreshold = options.subdivideThreshold ?? STROKE_DEFAULTS.subdivideThreshold;
  const maxDepth = options.maxSubdivDepth ?? STROKE_DEFAULTS.maxSubdivDepth;
  const gapMultiplier = options.gapMultiplier ?? STROKE_DEFAULTS.gapMultiplier;

  const stepPx = Math.max(1, options.screenRadiusPx * stepFraction);
  const segLen = Math.hypot(toScreen.x - fromScreen.x, toScreen.y - fromScreen.y);
  const steps = Math.max(1, Math.ceil(segLen / stepPx));

  const hits: SurfaceHitSample[] = [];
  let prevScreen = fromScreen;
  let prevHit = firstHit !== undefined ? firstHit : raycast(fromScreen);
  if (prevHit) hits.push(prevHit);

  function subdivide(
    sA: Vec2,
    hA: SurfaceHitSample,
    sB: Vec2,
    hB: SurfaceHitSample,
    depth: number,
  ): void {
    if (depth >= maxDepth) return;
    if (isStrokeGap(hA, hB, gapMultiplier)) return;
    const radius = Math.max(1e-6, Math.min(hA.worldRadius, hB.worldRadius));
    if (distance3(hA.point, hB.point) <= subdivideThreshold * radius) return;
    if (Math.hypot(sB.x - sA.x, sB.y - sA.y) < 0.25) return;

    const midScreen: Vec2 = { x: (sA.x + sB.x) * 0.5, y: (sA.y + sB.y) * 0.5 };
    const midHit = raycast(midScreen);
    if (!midHit) return; // miss = gap, do not bridge

    if (!isStrokeGap(hA, midHit, gapMultiplier)) {
      subdivide(sA, hA, midScreen, midHit, depth + 1);
    }
    hits.push({ ...midHit, source: 'subdivided' });
    if (!isStrokeGap(midHit, hB, gapMultiplier)) {
      subdivide(midScreen, midHit, sB, hB, depth + 1);
    }
  }

  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const curScreen: Vec2 = {
      x: fromScreen.x + (toScreen.x - fromScreen.x) * t,
      y: fromScreen.y + (toScreen.y - fromScreen.y) * t,
    };
    const curHit =
      i === steps && lastHit !== undefined ? lastHit : raycast(curScreen);
    if (prevHit && curHit && !isStrokeGap(prevHit, curHit, gapMultiplier)) {
      subdivide(prevScreen, prevHit, curScreen, curHit, 0);
    }
    if (curHit) {
      hits.push(curHit);
    }
    prevScreen = curScreen;
    prevHit = curHit;
  }

  return hits;
}
