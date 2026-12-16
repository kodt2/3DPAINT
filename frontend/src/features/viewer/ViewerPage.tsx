import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import * as THREE from 'three';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { ApiError } from '../../api/auth';
import { getModel, type ModelDetail } from '../../api/models';
import { getAppConfig } from '../../api/config';
import {
  downloadFile,
  listVersions,
  resolveVersionParam,
  restoreVersion,
  type VersionSelection,
  type VersionsPayload,
} from '../../api/versions';
import { formatNumber, formatSize } from '../../lib/format';
import { GlbLoadError, loadGlb, type GlbProgress, type ParsedGlb } from './glb-loader';
import { computeModelInfo, type ModelInfo } from './model-info';
import { DECODE_TIMEOUT_MS } from './viewer-config';
import { ModelScene } from './ModelScene';
import { strokeDiagnostics } from '../paint/diagnostics';
import { paintShapeMode } from '../paint/surface-dab';
import { StrokeDebugOverlay } from '../paint/StrokeDebugOverlay';
import { PaintPanel } from '../paint/PaintPanel';
import { usePaintSession } from '../paint/usePaint';
import { isWebGLAvailable } from './webgl';

/**
 * 3D viewer screen (step 3c.3): /spa/models/:id, a lazy chunk (three.js is
 * NOT bundled into login/library).
 *
 * States:
 * - the model detail comes from GET /api/models/{id} (owner-scoped, ADR
 *   0013): 404/403 renders "Модель не найдена";
 * - non-.glb extensions: a notice (the viewer is GLB-only) + download link;
 * - no WebGL: a friendly notice;
 * - GLB loading: progress bar, cancel via AbortController on unmount, one
 *   automatic refetch of the DTO when the presigned URL fails (expiry),
 *   then a friendly error (corrupt file, blocked external resource,
 *   unsupported compression, network/CORS);
 * - WebGL context loss: overlay with a scene-reload button (a fresh canvas
 *   gets a fresh context; the geometry is re-uploaded from the CPU data).
 */
export default function ViewerPage() {
  const { id } = useParams<{ id: string }>();
  if (!id) {
    return <NotFoundView />;
  }
  // key={id}: navigating between models remounts the component, so every
  // piece of state (detail, GLB status, progress) starts clean without a
  // reset inside an effect.
  return <ViewerModel key={id} id={id} />;
}

type DetailStatus = 'loading' | 'ready' | 'not-found' | 'error';
type GlbStatus = 'loading' | 'ready' | 'error';

function ViewerModel({ id }: { id: string }) {
  const [model, setModel] = useState<ModelDetail | null>(null);
  const [detailStatus, setDetailStatus] = useState<DetailStatus>('loading');
  const [object, setObject] = useState<THREE.Object3D | null>(null);
  // glTF material index per THREE.Material and the glTF JSON of the loaded
  // file: the paint session needs both (step 6.5c-3). Kept next to the object
  // so a reload replaces them together.
  const [associations, setAssociations] = useState<ParsedGlb['associations']>(undefined);
  const [gltfJson, setGltfJson] = useState<Record<string, unknown> | undefined>(undefined);
  const [glbStatus, setGlbStatus] = useState<GlbStatus>('loading');
  const [glbError, setGlbError] = useState('');
  const [progress, setProgress] = useState<GlbProgress | null>(null);
  const [showGrid, setShowGrid] = useState(true);
  const [contextLost, setContextLost] = useState(false);
  const [sceneKey, setSceneKey] = useState(0);
  const [glbAttempt, setGlbAttempt] = useState(0);
  // Versions & downloads (step 6.5c-1, TD-59).
  const [searchParams, setSearchParams] = useSearchParams();
  const [versions, setVersions] = useState<VersionsPayload | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [canDownloadProcessed, setCanDownloadProcessed] = useState(true);
  const presignedRetried = useRef(false);
  const controlsRef = useRef<OrbitControlsImpl | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const webglOk = useMemo(() => isWebGLAvailable(), []);

  function failLoad(error: unknown) {
    setGlbStatus('error');
    setGlbError(friendlyGlbError(error));
  }

  // 1) Model detail (fresh presigned downloadUrl on every fetch).
  useEffect(() => {
    let cancelled = false;
    getModel(id)
      .then((detail) => {
        if (cancelled) {
          return;
        }
        setModel(detail);
        setDetailStatus('ready');
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        setDetailStatus(
          error instanceof ApiError && (error.status === 404 || error.status === 403)
            ? 'not-found'
            : 'error',
        );
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  // ---- Versions (step 6.5c-1, TD-59) -------------------------------------
  // `?v=` is the single source of truth: "latest" (default, the processed GLB),
  // "original" (the untouched upload) or a texture version number. The selector
  // rewrites it with `replace`, so it never floods the browser history.
  const selection = resolveVersionParam(searchParams.get('v'));
  const refreshVersions = useCallback(() => {
    listVersions(id)
      .then(setVersions)
      .catch(() => setVersions(null));
  }, [id]);

  useEffect(() => {
    refreshVersions();
  }, [refreshVersions]);

  useEffect(() => {
    getAppConfig()
      .then((config) => setCanDownloadProcessed(config.canDownloadProcessed ?? true))
      .catch(() => setCanDownloadProcessed(true));
  }, []);

  const versionEntry =
    typeof selection === 'number'
      ? versions?.versions?.find((entry) => entry.version === selection)
      : undefined;
  const currentVersion = versions?.versions?.find((entry) => entry.isCurrent);
  // "latest" is the model's current processed object; it only exists once the
  // rebuild finished, so a Processing model resolves to null and the viewer
  // shows the progress state instead of an outdated GLB (that was the
  // "вьюер показывает чистую модель" bug).
  const activeGlbUrl =
    selection === 'original'
      ? versions?.original?.downloadUrl ?? null
      : selection === 'latest'
        ? model?.status === 'Ready'
          ? // The PROCESSED GLB (paint baked in), not the original upload — the
            // reason the viewer looked untouched after a save (TD-59).
            model.modelUrl ?? null
          : null
        : versionEntry?.modelUrl ?? null;

  /**
   * After a save the rebuild is asynchronous. Poll the DTO and only then swap
   * the GLB in: reloading earlier fetches the OLD processed object, which is
   * exactly what made the viewer look untouched.
   */
  useEffect(() => {
    if (!rebuilding) {
      return undefined;
    }

    let cancelled = false;
    const poll = async () => {
      try {
        const detail = await getModel(id);
        if (cancelled) return;
        setModel(detail);
        if (detail.status !== 'Processing' && detail.status !== 'Uploaded') {
          setRebuilding(false);
          refreshVersions();
          setGlbAttempt((attempt) => attempt + 1);
        }
      } catch {
        // Keep polling: a blip must not leave the viewer stuck.
      }
    };

    const timer = window.setInterval(() => void poll(), 1500);
    void poll();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [rebuilding, id, refreshVersions]);

  const runDownload = useCallback(
    async (version: VersionSelection, target: 'glb' | 'original' | 'png') => {
      setDownloadError('');
      try {
        await downloadFile(id, { version, target });
      } catch {
        setDownloadError('Не удалось скачать файл. Попробуйте ещё раз.');
      }
    },
    [id],
  );

  const selectVersion = useCallback(
    (value: string) => {
      const next = new URLSearchParams(searchParams);
      const param = value === 'latest' ? null : value;
      if (param === null) {
        next.delete('v');
      } else {
        next.set('v', param);
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const makeCurrent = useCallback(async () => {
    if (typeof selection !== 'number') return;
    setDownloadError('');
    try {
      await restoreVersion(id, selection);
      setRebuilding(true);
    } catch {
      setDownloadError('Не удалось сделать версию текущей. Попробуйте ещё раз.');
    }
  }, [id, selection]);

  // 2) GLB download + parse. One retry with a fresh DTO when the presigned
  // URL fails (it lives 30 minutes); aborts on unmount/navigation.
  useEffect(() => {
    if (!model) {
      return;
    }
    if (modelExtension(model.name) !== '.glb' || !webglOk) {
      return;
    }
    if (model.status === 'Failed') {
      // A rejected upload has no processed GLB and never will: show the reason
      // instead of an endless "Загрузка…" (the library card shows it too).
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot on a terminal status
      failLoad(new GlbLoadError(model.failureReason ?? 'Модель не была обработана.', 'parse'));
      return;
    }

    if (!activeGlbUrl) {
      const missingForADifferentReason =
        (selection === 'original' && versions !== null) ||
        (selection === 'latest' && model.status === 'Ready');
      if (missingForADifferentReason) {
        // The DTO/versions say the object exists but no URL came back: the old
        // defensive error, so the viewer never hangs silently.
        failLoad(new Error('missing downloadUrl'));
        return;
      }

      // A version that is not rebuilt yet (or the model is still Processing):
      // stay on the "Обрабатывается…" state instead of loading a stale GLB.
      setGlbStatus('loading');
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    // The marker is set once per canvas; without clearing it a version switch
    // would look "drawn" before the new GLB arrives.
    wrapperRef.current?.removeAttribute('data-viewer-drawn');
    // The GLB state machine must be reset when a fresh DTO arrives (the
    // presigned-URL retry path) — an effect-level reset is the only place
    // where "model changed" is observable.
    setGlbStatus('loading');
    setGlbError('');
    setProgress(null);

    loadGlb(activeGlbUrl, {
      signal: controller.signal,
      onProgress: (p) => {
        if (!cancelled) {
          setProgress(p);
        }
      },
    })
      .then((parsed) => {
        if (cancelled) {
          return;
        }
        setObject(parsed.scene);
        setAssociations(parsed.associations);
        setGltfJson(parsed.json);
        setGlbStatus('ready');
        setContextLost(false);
      })
      .catch(async (error: unknown) => {
        if (cancelled) {
          return;
        }
        if (error instanceof GlbLoadError && error.kind === 'aborted') {
          return;
        }
        if (
          error instanceof GlbLoadError &&
          (error.kind === 'http' || error.kind === 'network') &&
          !presignedRetried.current
        ) {
          presignedRetried.current = true;
          try {
            const fresh = await getModel(id);
            if (!cancelled) {
              setModel(fresh);
              setGlbAttempt((a) => a + 1);
            }
          } catch {
            if (!cancelled) {
              failLoad(error);
            }
          }
          return;
        }
        failLoad(error);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [model, versions, selection, activeGlbUrl, glbAttempt, webglOk, id]);

  const info = useMemo(() => (object ? computeModelInfo(object) : null), [object]);

  // Paint slice 1 (step 6.5a, ADR 0010): available only for a Ready model with
  // UVs — the server enforces the same rules (409 texture_requires_uv /
  // model_not_ready), the disabled button just explains it earlier.
  const canPaint = model?.status === 'Ready' && model?.hasUv === true && glbStatus === 'ready';
  /**
   * glTF `materials[i]` of a THREE.Material, from the loader associations
   * (three r187 `parser.associations`, cloned into duplicated materials).
   * This is the index the save names and the rebuild rewrites — never a
   * traversal counter, which would break on shared materials.
   */
  const materialIndexOf = useCallback(
    (material: THREE.Material) => associations?.get(material)?.materials ?? null,
    [associations],
  );

  const paint = usePaintSession({
    modelId: id,
    object,
    canPaint,
    materialIndex: materialIndexOf,
    gltfJson,
    onSaved: () => {
      // Do NOT reload the GLB yet: Processing has not rebuilt it, so the file
      // on the current URL is still the unpainted one. The polling effect
      // swaps it in once the model is Ready and the versions are refreshed.
      setRebuilding(true);
    },
  });

  /**
   * Entering paint mode always edits the LATEST version (6.5c-2): the brush
   * writes over the current texture, so starting from an old version would
   * silently repaint history. The selector is disabled while painting.
   */
  function startPainting() {
    if (selection !== 'latest') {
      selectVersion('latest');
    }
    paint.start();
  }

  /**
   * Tiling / overlapping UV warning (step 6.5c-3, ADR 0010 поправка 6.5c-3).
   * One deliberately soft text for both levels (step 6.5e decision): >2 means
   * "a stroke may repeat", >5 means "the same texels are shared by many
   * triangles". The user cannot act differently on the two numbers, and the
   * measured ratio is an exact number only up to the server's triangle budget
   * (UV_ANALYSIS_MAX_TRIANGLES), so the text must not promise precision.
   */
  const uvWarning = useMemo(() => {
    // The level is computed server-side (UV_OVERLAP_THRESHOLD=2,
    // UV_OVERLAP_STRONG_THRESHOLD=5), so the numbers live in one place.
    const messages: string[] = [];
    if (model?.uvOverlapLevel === 'strong' || model?.uvOverlapLevel === 'symmetric') {
      messages.push(
        'У модели перекрывающаяся (возможно, симметричная) развёртка: штрих может появиться в нескольких местах модели, в том числе в зеркальной части.',
      );
    }
    if (model?.uvTiled) {
      messages.push('Развёртка повторяется (тайлинг): штрих может повториться несколько раз по поверхности.');
    }
    if (messages.length === 0) {
      return null;
    }
    return `${messages.join(' ')} Это свойство развёртки модели, а не ошибка кисти.`;
  }, [model]);

  /** «Редактируется: версия N (последняя)» — what the brush writes over. */
  const editedVersionLabel = useMemo(() => {
    const latest = versions?.versions?.find((entry) => entry.isCurrent);
    const number = latest?.version ?? currentVersion?.version ?? 0;
    return number > 0
      ? `Редактируется: версия ${number} (последняя)`
      : 'Редактируется: последняя версия';
  }, [versions, currentVersion]);

  function handleReloadScene() {
    wrapperRef.current?.removeAttribute('data-viewer-drawn');
    setContextLost(false);
    setSceneKey((k) => k + 1);
  }

  if (detailStatus === 'not-found') {
    return <NotFoundView />;
  }
  if (detailStatus === 'error') {
    return (
      <main className={'page viewer-page' + (paint.enabled ? ' viewer-painting' : '')}>
        <p role="alert">Не удалось получить модель.</p>
        <p>
          <Link to="/library">← В библиотеку</Link>
        </p>
      </main>
    );
  }
  if (!model) {
    return (
      <main className="page viewer-page">
        <p>Загрузка модели…</p>
      </main>
    );
  }

  const extension = modelExtension(model.name);

  return (
    <main className="page viewer-page">
      <header className="viewer-header">
        <div className="viewer-title">
          <h1 title={model.name ?? undefined}>{model.name}</h1>
          <p className="viewer-meta">{formatSize(model.sizeBytes ?? 0)}</p>
        </div>
        <div className="viewer-actions">
          <button
            type="button"
            className="viewer-action-secondary"
            onClick={() => controlsRef.current?.reset()}
            disabled={glbStatus !== 'ready'}
          >
            Сбросить камеру
          </button>
          <label className="viewer-grid-toggle">
            <input
              type="checkbox"
              checked={showGrid}
              onChange={(event) => setShowGrid(event.target.checked)}
              disabled={glbStatus !== 'ready'}
            />
            Сетка
          </label>
          <button
            type="button"
            className={'paint-toggle' + (paint.enabled ? ' paint-toggle-active' : '')}
            aria-pressed={paint.enabled}
            onClick={() => (paint.enabled ? paint.stop() : startPainting())}
            disabled={!canPaint && !paint.enabled}
            title={
              canPaint
                ? undefined
                : model.status !== 'Ready'
                  ? 'Покраска доступна после обработки модели'
                  : 'У модели нет UV-развёртки — покраска недоступна'
            }
          >
            {paint.enabled ? 'Закончить рисование' : 'Рисовать'}
          </button>
          <label className="viewer-version">
            <span>Версия</span>
            <select
              aria-label="Версия модели"
              value={selection === 'latest' ? 'latest' : String(selection)}
              onChange={(event) => selectVersion(event.target.value)}
              // Painting edits the newest version, so the version cannot move
              // under the brush: it is fixed until the mode is left (6.5c-2).
              disabled={paint.enabled}
              title={paint.enabled ? 'Пока вы рисуете, версия зафиксирована' : undefined}
            >
              <option value="latest">Последняя</option>
              <option value="original">Исходная</option>
              {versions?.versions?.map((entry) => (
                <option key={entry.version} value={String(entry.version)}>
                  {`Версия ${entry.version}`}
                  {entry.status === 'Applied' ? '' : ` (${entry.status})`}
                </option>
              ))}
            </select>
          </label>
          {typeof selection === 'number' && !versionEntry?.isCurrent && (
            <button type="button" onClick={() => void makeCurrent()} disabled={rebuilding}>
              Сделать текущей
            </button>
          )}
          {canDownloadProcessed && (
            <button
              type="button"
              className="viewer-action-secondary"
              onClick={() => void runDownload(selection, 'glb')}
              disabled={rebuilding}
              title="Пересобранная модель с вшитой покраской"
            >
              Скачать модель
            </button>
          )}
          <button
            type="button"
            className="viewer-action-secondary"
            onClick={() => void runDownload('original', 'original')}
          >
            Исходный файл
          </button>
          {currentVersion?.version ? (
            <button
              type="button"
              className="viewer-action-secondary"
              onClick={() => void runDownload(currentVersion.version!, 'png')}
            >
              Текстура PNG
            </button>
          ) : null}
          <Link to="/library">← В библиотеку</Link>
        </div>
      </header>

      {extension !== '.glb' ? (
        <div className="viewer-notice" role="status">
          <p>Просмотр 3D недоступен для {extension ? `формата ${extension}` : 'этого файла'}.</p>
          <p>Файл можно скачать по кнопке выше.</p>
        </div>
      ) : !webglOk ? (
        <div className="viewer-notice" role="alert">
          <p>WebGL недоступен в вашем браузере — 3D-просмотр работать не будет.</p>
          <p>Обновите браузер или включите аппаратное ускорение.</p>
        </div>
      ) : (
        <div className={'viewer-body' + (paint.enabled ? ' viewer-body-paint' : '')}>
          <div ref={wrapperRef} className="viewer-canvas-wrap">
            {glbStatus === 'ready' && object && !contextLost && (
              <ModelScene
                key={sceneKey}
                object={object}
                showGrid={showGrid}
                controlsRef={controlsRef}
                wrapperRef={wrapperRef}
                onContextLost={() => setContextLost(true)}
                paint={{
                  active: paint.enabled && canPaint && paint.mode === 'draw',
                  surfaces: paint.surfaces,
                  screenRadiusPx: Math.max(4, paint.brush.radius),
                  onDabTriangles: paint.dabTrianglesAt,
                  brushColor: paint.brush.color,
                  brushOpacity: paint.brush.opacity,
                  erase: paint.erase,
                  fallbackTexelRadius: paint.brush.radius,
                  hardness: paint.brush.hardness,
                  shapeMode: paintShapeMode(),
                  onBeginStroke: paint.beginStroke,
                  onDab: paint.dabAt,
                  onDabShaped: paint.dabShapedAt,
                  onEndStroke: paint.endStroke,
                  onTraceStart: (viewport) => {
                    const textures: Record<number, { width: number; height: number }> = {};
                    for (const surface of paint.surfaces.current?.list ?? []) {
                      textures[surface.materialIndex] = {
                        width: surface.width,
                        height: surface.height,
                      };
                    }
                    strokeDiagnostics.begin({
                      model: model?.name ?? id,
                      viewport,
                      brush: {
                        color: paint.brush.color,
                        opacity: paint.brush.opacity,
                        hardness: paint.brush.hardness,
                        size: paint.brush.radius,
                        erase: paint.erase,
                      },
                      textures,
                    });
                  },
                  onTraceSample: (trace) => strokeDiagnostics.sample(trace),
                  onTraceEnd: () => strokeDiagnostics.end(),
                }}
              />
            )}
            {paint.enabled && paint.mode === 'draw' && strokeDiagnostics.enabled && (
              <StrokeDebugOverlay diagnostics={strokeDiagnostics} />
            )}
            {paint.enabled && paint.mode === 'draw' && (
              <BrushCursor
                wrapperRef={wrapperRef}
                radius={paint.brush.radius}
                textureWidth={paint.surfaces.current?.list[0]?.width}
              />
            )}
            {rebuilding && (
              <div className="viewer-loading" role="status">
                Обрабатывается… Покраска появится после пересборки модели.
              </div>
            )}
            {downloadError && (
              <div className="viewer-error" role="alert">
                <p>{downloadError}</p>
              </div>
            )}
            {glbStatus === 'loading' && !rebuilding && (
              <div className="viewer-loading" role="status">
                {progress?.total
                  ? `Загрузка… ${Math.min(100, Math.round((progress.loaded / progress.total) * 100))}%`
                  : 'Загрузка…'}
              </div>
            )}
            {glbStatus === 'error' && (
              <div className="viewer-error" role="alert">
                <p>{glbError}</p>
              </div>
            )}
            {contextLost && (
              <div className="viewer-error" role="alert">
                <p>Контекст WebGL потерян.</p>
                <button type="button" onClick={handleReloadScene}>
                  Перезагрузить сцену
                </button>
              </div>
            )}
          </div>
          {paint.enabled ? (
            <PaintPanel
              session={paint}
              modelId={id}
              editedVersionLabel={editedVersionLabel}
              uvWarning={uvWarning}
              triangleCount={info?.triangleCount}
              onClose={paint.stop}
            />
          ) : (
            glbStatus === 'ready' && info && <ModelInfoPanel info={info} />
          )}
        </div>
      )}
    </main>
  );
}

function ModelInfoPanel({ info }: { info: ModelInfo }) {
  return (
    <aside className="viewer-info" role="complementary" aria-label="Информация о модели">
      <h2>Информация о модели</h2>
      <dl className="viewer-info-list">
        <div>
          <dt>Вершины</dt>
          <dd>{info.vertexCount.toLocaleString('ru-RU')}</dd>
        </div>
        <div>
          <dt>Треугольники</dt>
          <dd>{info.triangleCount.toLocaleString('ru-RU')}</dd>
        </div>
        <div>
          <dt>Мешей</dt>
          <dd>{info.meshCount}</dd>
        </div>
        <div>
          <dt>Материалов</dt>
          <dd>{info.materialCount}</dd>
        </div>
        <div>
          <dt>Текстур</dt>
          <dd>{info.textureCount}</dd>
        </div>
        <div>
          <dt>Размеры (X × Y × Z)</dt>
          <dd>
            {formatNumber(info.size.x)} × {formatNumber(info.size.y)} × {formatNumber(info.size.z)}
          </dd>
        </div>
        <div>
          <dt>UV</dt>
          <dd>{info.hasUv ? 'да' : 'нет'}</dd>
        </div>
      </dl>
    </aside>
  );
}

function NotFoundView() {
  return (
    <main className="page viewer-page">
      <h1>Модель не найдена</h1>
      <p>Возможно, модель была удалена или принадлежит другому пользователю.</p>
      <p>
        <Link to="/library">← В библиотеку</Link>
      </p>
    </main>
  );
}

function friendlyGlbError(error: unknown): string {
  if (error instanceof GlbLoadError) {
    switch (error.kind) {
      case 'compression':
        return 'Не удалось декодировать сжатые данные файла (Draco/Meshopt/KTX2). Файл повреждён.';
      case 'unsupported-extension':
        return `Файл использует glTF-расширение, которое вьюер не поддерживает: ${error.detail ?? 'неизвестное'}.`;
      case 'decode-timeout':
        return `Декодирование файла не завершилось за ${DECODE_TIMEOUT_MS / 1000} с. Попробуйте ещё раз или проверьте файл.`;
      case 'http':
        return 'Не удалось скачать файл (ссылка истекла или недоступна).';
      case 'network':
        return 'Не удалось скачать файл (ошибка сети или CORS).';
      case 'parse':
        return 'Файл повреждён или не является корректным GLB.';
      default:
        return 'Не удалось загрузить модель.';
    }
  }
  return 'Не удалось загрузить модель.';
}

function modelExtension(name: string | null | undefined): string {
  if (!name) {
    return '';
  }
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

/**
 * Brush cursor (6.5c-2, TD-60): a circle over the model whose diameter follows
 * the brush size, so "Размер 128 px" is something you can see before painting.
 *
 * The ring is a DOM overlay, not a canvas change: the pointer events keep going
 * to the 3D scene. The texture radius is converted to screen pixels through the
 * canvas width (the whole texture is assumed to span the model), which is an
 * approximation on a perspective view — documented in ADR 0010 (поправка
 * 6.5c-2). It is a hint, not a measurement instrument.
 */
function BrushCursor({
  wrapperRef,
  radius,
  textureWidth,
}: {
  wrapperRef: React.RefObject<HTMLDivElement | null>;
  radius: number;
  textureWidth?: number;
}) {
  const [cursor, setCursor] = useState<{ x: number; y: number; diameter: number } | null>(null);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return undefined;
    const onMove = (event: PointerEvent) => {
      const rect = wrapper.getBoundingClientRect();
      // Matches SurfacePaintController's screen-space radius directly (6.5c-3b).
      const diameter = Math.min(240, Math.max(8, radius * 2));
      setCursor({
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
        diameter,
      });
    };
    const onLeave = () => setCursor(null);
    wrapper.addEventListener('pointermove', onMove);
    wrapper.addEventListener('pointerleave', onLeave);
    return () => {
      wrapper.removeEventListener('pointermove', onMove);
      wrapper.removeEventListener('pointerleave', onLeave);
    };
  }, [wrapperRef, radius, textureWidth]);

  if (!cursor) return null;

  return (
    <span
      className="paint-cursor-ring"
      data-testid="paint-cursor-ring"
      aria-hidden="true"
      style={{
        transform: `translate(${cursor.x - cursor.diameter / 2}px, ${cursor.y - cursor.diameter / 2}px)`,
        width: `${cursor.diameter}px`,
        height: `${cursor.diameter}px`,
      }}
    />
  );
}
