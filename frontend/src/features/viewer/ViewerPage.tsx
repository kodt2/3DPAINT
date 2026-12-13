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
import { GlbLoadError, loadGlb, type GlbProgress } from './glb-loader';
import { computeModelInfo, type ModelInfo } from './model-info';
import { DECODE_TIMEOUT_MS } from './viewer-config';
import { ModelScene } from './ModelScene';
import { PaintPanel } from '../paint/PaintPanel';
import { usePaintPointer, usePaintSession } from '../paint/usePaint';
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
  const paint = usePaintSession({
    modelId: id,
    object,
    canPaint,
    onSaved: () => {
      // Do NOT reload the GLB yet: Processing has not rebuilt it, so the file
      // on the current URL is still the unpainted one. The polling effect
      // swaps it in once the model is Ready and the versions are refreshed.
      setRebuilding(true);
    },
  });
  const paintHandlers = usePaintPointer({
    // Only while the model can be painted: once a save puts it into Processing
    // the object on screen is stale, and a stroke would land on a texture the
    // server is about to replace.
    active: paint.enabled && canPaint,
    surface: paint.surface,
    onBegin: paint.beginStroke,
    onStroke: paint.strokeTo,
    onEnd: paint.endStroke,
  });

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
      <main className="page viewer-page">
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
            onClick={() => (paint.enabled ? paint.stop() : paint.start())}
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
              onClick={() => void runDownload(selection, 'glb')}
              disabled={rebuilding}
              title="Пересобранная модель с вшитой покраской"
            >
              Скачать модель
            </button>
          )}
          <button type="button" onClick={() => void runDownload('original', 'original')}>
            Исходный файл
          </button>
          {currentVersion?.version ? (
            <button
              type="button"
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
        <div className="viewer-body">
          <div ref={wrapperRef} className="viewer-canvas-wrap">
            {glbStatus === 'ready' && object && !contextLost && (
              <ModelScene
                key={sceneKey}
                object={object}
                showGrid={showGrid}
                controlsRef={controlsRef}
                wrapperRef={wrapperRef}
                onContextLost={() => setContextLost(true)}
                paint={{ active: paint.enabled, handlers: paintHandlers }}
              />
            )}
            {paint.enabled && (
              <PaintPanel session={paint} modelId={id} onClose={paint.stop} />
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
          {glbStatus === 'ready' && info && <ModelInfoPanel info={info} />}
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
