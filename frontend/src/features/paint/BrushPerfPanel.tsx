import { useEffect, useRef, useState } from 'react';
import { brushPerf, type PerfSnapshot } from './perf';

/**
 * On-screen brush profile (step 6.5f): what the user sees when the brush lags.
 *
 * The lag report was "on a real laptop, big brushes appear with a delay". The
 * numbers needed to judge that cannot be reproduced in CI (the stand has no
 * GPU), so this panel shows the LIVE stages and has one button that copies a
 * JSON profile — no images, no file names, no secrets — that the user can paste
 * back. Steps 6.5e/6.5f already record every stage; this is the readable face
 * of the same data (`?paintDebug=1`).
 *
 * Cost: the panel samples at 4 Hz and only while paint mode is open; with
 * `paintDebug` off it is not rendered at all, and the recorder itself does
 * nothing.
 */

const WINDOW = 100;
const REFRESH_MS = 250;

const STAGE_LABELS: [string, string][] = [
  ['handler', 'pointermove'],
  ['raycast', 'raycast'],
  ['shapecast', 'треугольники в сфере'],
  ['rasterise', 'растеризация отпечатка'],
  ['engine', 'заливка маски'],
  ['flush', 'dirty → холст'],
  ['upload', 'dirty → GPU'],
  ['beginStroke', 'снимок undo'],
  ['react', 'React-состояние'],
];

export interface BrushPerfPanelProps {
  modelId: string;
  /** Model triangle count when known (from the library DTO). */
  triangleCount?: number;
  /** Canvas size in px (the paint texture can be larger). */
  canvasSize?: { width: number; height: number };
}

function gpuInfo(): { renderer: string; vendor: string; webgl: string } {
  try {
    const canvas = document.querySelector('.viewer-canvas-wrap canvas') as HTMLCanvasElement | null;
    const gl = canvas?.getContext('webgl2') ?? canvas?.getContext('webgl');
    if (!gl) return { renderer: 'no webgl', vendor: 'no webgl', webgl: 'none' };
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = debugInfo
      ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL))
      : String(gl.getParameter(gl.RENDERER));
    const vendor = debugInfo
      ? String(gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL))
      : String(gl.getParameter(gl.VENDOR));
    const version = gl.getParameter(gl.VERSION) as string;
    return { renderer, vendor, webgl: version };
  } catch {
    return { renderer: 'unavailable', vendor: 'unavailable', webgl: 'unavailable' };
  }
}

function stagesOf(snapshot: PerfSnapshot) {
  const stages: Record<string, { count: number; p50: number; p95: number; max: number }> = {};
  for (const [key] of STAGE_LABELS) {
    const stage = snapshot.stages[key];
    if (!stage || stage.count === 0) continue;
    stages[key] = { count: stage.count, p50: stage.p50, p95: stage.p95, max: stage.max };
  }
  return stages;
}

export function BrushPerfPanel({ modelId, triangleCount, canvasSize }: BrushPerfPanelProps) {
  const [snapshot, setSnapshot] = useState<PerfSnapshot | null>(null);
  const [copied, setCopied] = useState<'idle' | 'ok' | 'failed'>('idle');
  const snapshotRef = useRef<PerfSnapshot | null>(null);

  useEffect(() => {
    if (!brushPerf.enabled) return undefined;
    const update = () => {
      const next = brushPerf.snapshotWindow(WINDOW);
      snapshotRef.current = next;
      setSnapshot(next);
    };
    update();
    const timer = window.setInterval(update, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  if (!brushPerf.enabled || !snapshot) return null;

  const counters = snapshot.counters;
  const dabs = counters.dabs ?? 0;
  const radiusPx = counters.strokeStartRadiusPx ?? 0;
  const texelsPerDab = dabs > 0 ? Math.round((counters.texels ?? 0) / dabs) : 0;
  const candidatesPerDab = dabs > 0 ? Math.round((counters.candidates ?? 0) / dabs) : 0;
  const fps = snapshot.frameP50 > 0 ? Math.round(1000 / snapshot.frameP50) : 0;
  const dabMsPerFrame =
    snapshot.frames > 0
      ? Math.round(
          (['raycast', 'shapecast', 'rasterise', 'engine', 'flush', 'upload'] as const).reduce(
            (sum, key) => sum + (snapshot.stages[key]?.total ?? 0),
            0,
          ) /
            snapshot.frames *
            100,
        ) / 100
      : 0;

  const copy = async () => {
    const current = snapshotRef.current;
    if (!current) return;
    const gpu = gpuInfo();
    const profile = {
      version: 1,
      at: new Date().toISOString(),
      app: 'paint-brush-profile',
      environment: {
        userAgent: navigator.userAgent,
        devicePixelRatio: window.devicePixelRatio,
        hardwareConcurrency: navigator.hardwareConcurrency,
        gpu,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        canvas: canvasSize ?? null,
      },
      model: { id: modelId, triangleCount: triangleCount ?? null },
      brush: { radiusPx, shape: new URLSearchParams(window.location.search).get('paintShape') ?? 'sphere' },
      stroke: {
        dabs,
        discDabs: counters.discDabs ?? 0,
        sphereNoTriangles: counters.sphereNoTriangles ?? 0,
        sphereNoTexels: counters.sphereNoTexels ?? 0,
        texelsPerDab,
        candidatesPerDab,
        dirtyMaxPx: counters.dirtyMaxPx ?? 0,
        uploadPxTotal: counters.uploadPx ?? 0,
        queueDepthMax: counters.queueDepthMax ?? 0,
        duplicateDabsSkipped: counters.duplicateDabsSkipped ?? 0,
      },
      frame: {
        frames: current.frames,
        p50: current.frameP50,
        p95: current.frameP95,
        fps,
        longFrames: current.longFrames,
        dabMsPerFrame,
      },
      latency: {
        count: current.latencyCount,
        p50: current.latencyP50,
        p95: current.latencyP95,
        max: current.latencyMax,
      },
      stages: stagesOf(current),
      counters,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(profile, null, 2));
      setCopied('ok');
    } catch {
      setCopied('failed');
    }
    window.setTimeout(() => setCopied('idle'), 2000);
  };

  return (
    <section className="paint-debug-perf" data-testid="paint-perf-panel">
      <h3>Профиль кисти</h3>
      <p className="paint-debug-perf-summary">
        {fps} fps · кадр p50/p95 {snapshot.frameP50}/{snapshot.frameP95} мс · отпечатки{' '}
        {dabMsPerFrame} мс/кадр · задержка p95 {snapshot.latencyP95} мс
      </p>
      <p className="paint-debug-perf-summary">
        R={radiusPx} px · {texelsPerDab} текселей/отпечаток · {candidatesPerDab} треугольников ·
        dirty {counters.dirtyMaxPx ?? 0} px
      </p>
      <table>
        <thead>
          <tr>
            <th>этап</th>
            <th>p50</th>
            <th>p95</th>
            <th>max</th>
          </tr>
        </thead>
        <tbody>
          {STAGE_LABELS.map(([key, label]) => {
            const stage = snapshot.stages[key];
            if (!stage || stage.count === 0) return null;
            return (
              <tr key={key}>
                <td>{label}</td>
                <td>{stage.p50}</td>
                <td>{stage.p95}</td>
                <td>{stage.max}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <button type="button" className="paint-button" onClick={() => void copy()}>
        {copied === 'ok'
          ? 'Профиль скопирован'
          : copied === 'failed'
            ? 'Не удалось скопировать'
            : 'Скопировать профиль'}
      </button>
    </section>
  );
}
