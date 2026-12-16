/* eslint-disable react-hooks/set-state-in-effect -- the version list is fetched
 * imperatively after a save; the panel mirrors an external resource. */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { PaintSession } from './usePaint';
import { brushPerf } from './perf';
import { BrushPerfPanel } from './BrushPerfPanel';
import { BRUSH_PRESETS } from './surface';
import { listTextureVersions, type TextureVersion } from './paint-api';
import { strokeDiagnostics } from './diagnostics';
import './paint.css';

/**
 * The brush panel of the viewer (step 6.5a, ADR 0010 §8).
 *
 * Compact glass panel over the canvas: colour (native colour input + presets),
 * size, hardness, opacity, eraser, undo/redo, «Сохранить», the version history
 * and the unsaved-changes indicator. Everything is keyboard reachable and
 * labelled; sliders show their value as text (never colour alone).
 */
export function PaintPanel({
  session,
  modelId,
  editedVersionLabel,
  uvWarning,
  triangleCount,
  onClose,
}: {
  session: PaintSession;
  modelId: string;
  /** Triangle count of the model, reported by the debug profile (step 6.5f). */
  triangleCount?: number;
  /** «Редактируется: версия N (последняя)» — the version is fixed in paint mode. */
  editedVersionLabel: string;
  /** Warning about tiling/overlapping UVs of this model (step 6.5c-3). */
  uvWarning?: string | null;
  onClose: () => void;
}) {
  // Step 6.5e: a render counter, so the brush measurement can see how many
  // times the panel re-renders during one stroke (debug-only side effect).
  brushPerf.count('render:PaintPanel');
  // 6.5c-2 (TD-60): the panel is a column next to the scene on desktop and a
  // bottom sheet on a phone; collapsed it keeps the essentials one tap away.
  const [collapsed, setCollapsed] = useState(false);
  const [versions, setVersions] = useState<TextureVersion[]>([]);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [loadingVersions, setLoadingVersions] = useState(false);

  const refresh = useMemo(
    () => async () => {
      setLoadingVersions(true);
      try {
        setVersions(await listTextureVersions(modelId));
        setVersionsError(null);
      } catch {
        setVersionsError('Не удалось загрузить историю версий.');
      } finally {
        setLoadingVersions(false);
      }
    },
    [modelId],
  );

  useEffect(() => {
    void refresh();
  }, [refresh, session.status]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!session.enabled) return;
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) return;

      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        session.undo();
      } else if ((key === 'z' && event.shiftKey) || key === 'y') {
        event.preventDefault();
        session.redo();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [session]);

  // Per-material canvases (step 6.5c-3). `revision` moves when the session
  // starts or the GLB is reloaded, `changedCount` when a stroke lands.
  const surfaces = session.surfaces.current?.list ?? [];
  const changedMaterials = surfaces.filter((surface) => surface.changed);

  const sizeLabel = `${Math.round(session.brush.radius * 2)} px`;
  const hardnessLabel = `${Math.round(session.brush.hardness * 100)} %`;
  const opacityLabel = `${Math.round(session.brush.opacity * 100)} %`;

  return (
    <section
      className={'paint-panel' + (collapsed ? ' paint-panel-collapsed' : '')}
      aria-label="Панель рисования"
    >
      <header className="paint-panel-header">
        <h2>
          Рисование
          {session.dirty && !session.isSaving && (
            <span className="paint-unsaved-dot" aria-hidden="true" />
          )}
        </h2>
        <div className="paint-panel-header-actions">
          <button
            type="button"
            className="paint-icon-button"
            onClick={() => setCollapsed((value) => !value)}
            aria-expanded={!collapsed}
            aria-controls="paint-panel-body"
            aria-label={collapsed ? 'Развернуть настройки' : 'Свернуть настройки'}
            title={collapsed ? 'Развернуть настройки' : 'Свернуть настройки'}
          >
            {collapsed ? '⟩' : '⟨'}
          </button>
          <button
            type="button"
            className="paint-close"
            onClick={onClose}
            aria-label="Закрыть режим рисования"
          >
            ✕
          </button>
        </div>
      </header>

      <p className="paint-editing" title="Версия фиксируется на время рисования">
        {editedVersionLabel}
      </p>

      <div className="paint-row paint-mode-row">
        <div className="paint-mode" role="group" aria-label="Инструмент указателя">
          <button
            type="button"
            className={'paint-tool' + (session.mode === 'draw' ? ' paint-tool-active' : '')}
            aria-pressed={session.mode === 'draw'}
            onClick={() => session.setMode('draw')}
          >
            Кисть
          </button>
          <button
            type="button"
            className={'paint-tool' + (session.mode === 'orbit' ? ' paint-tool-active' : '')}
            aria-pressed={session.mode === 'orbit'}
            onClick={() => session.setMode('orbit')}
            title="Вращать и приближать модель, не рисуя"
          >
            Камера
          </button>
        </div>
      </div>

      <div id="paint-panel-body" className="paint-panel-body" hidden={collapsed}>
        <div className="paint-row">
        <label className="paint-field paint-field-color">
          <span>Цвет</span>
          <input
            type="color"
            value={session.brush.color}
            onChange={(event) => session.setBrush({ ...session.brush, color: event.target.value })}
            aria-label="Цвет кисти"
          />
        </label>
        <div className="paint-presets" role="group" aria-label="Пресеты цвета">
          {BRUSH_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className="paint-preset"
              style={{ background: preset }}
              aria-label={`Цвет ${preset}`}
              aria-pressed={session.brush.color.toLowerCase() === preset}
              onClick={() => session.setBrush({ ...session.brush, color: preset })}
            />
          ))}
        </div>
      </div>

      <label className="paint-field">
        <span>
          Размер <output>{sizeLabel}</output>
        </span>
        <input
          type="range"
          min={1}
          max={64}
          step={1}
          value={Math.round(session.brush.radius)}
          onChange={(event) =>
            session.setBrush({ ...session.brush, radius: Number(event.target.value) })
          }
          aria-valuetext={sizeLabel}
        />
      </label>

      <label className="paint-field">
        <span>
          Жёсткость <output>{hardnessLabel}</output>
        </span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={Math.round(session.brush.hardness * 100)}
          onChange={(event) =>
            session.setBrush({ ...session.brush, hardness: Number(event.target.value) / 100 })
          }
          aria-valuetext={hardnessLabel}
        />
      </label>

      <label className="paint-field">
        <span>
          Прозрачность <output>{opacityLabel}</output>
        </span>
        <input
          type="range"
          min={5}
          max={100}
          step={1}
          value={Math.round(session.brush.opacity * 100)}
          onChange={(event) =>
            session.setBrush({ ...session.brush, opacity: Number(event.target.value) / 100 })
          }
          aria-valuetext={opacityLabel}
        />
      </label>

      </div>

      <div className="paint-row paint-row-tools">
        <button
          type="button"
          className={'paint-tool' + (session.erase ? ' paint-tool-active' : '')}
          aria-pressed={session.erase}
          onClick={() => session.setErase(!session.erase)}
        >
          Ластик
        </button>
        <span className="paint-shortcut" aria-hidden="true">
          Ctrl+Z / Ctrl+⇧Z
        </span>
        <button type="button" className="paint-tool" onClick={session.undo} disabled={!session.canUndo}>
          Отменить
        </button>
        <button type="button" className="paint-tool" onClick={session.redo} disabled={!session.canRedo}>
          Повторить
        </button>
      </div>

      <div className="paint-save">
        <button
          type="button"
          className="paint-save-button"
          onClick={() => void session.save()}
          disabled={session.saveButtonState !== 'ready'}
          aria-busy={session.isSaving || undefined}
        >
          {session.isSaving ? 'Сохраняем…' : 'Сохранить'}
        </button>
        {session.versionPending && (
          <span className="paint-dirty" role="status">
            Проверяем текущую версию…
          </span>
        )}
        {session.dirty && !session.isSaving && !session.versionPending && (
          <span className="paint-dirty" role="status">
            Есть несохранённые изменения
          </span>
        )}
        {session.status === 'saved' && !session.dirty && (
          <span className="paint-saved" role="status">
            Сохранено, модель пересобирается…
          </span>
        )}
      </div>

      {session.error && (
        <p className="paint-error" role="alert">
          {session.error}
        </p>
      )}

      <div className="paint-materials">
        <h3>
          Материалы
          {changedMaterials.length > 0 && (
            <span className="paint-materials-changed">
              изменено: {changedMaterials.length}
            </span>
          )}
        </h3>
        {surfaces.length === 0 && <p className="paint-muted">Загрузка материалов…</p>}
        <ul className="paint-material-list">
          {surfaces.map((surface) => (
            <li
              key={surface.materialIndex}
              className={'paint-material' + (surface.changed ? ' paint-material-changed' : '')}
            >
              <span className="paint-material-name">{surface.name}</span>
              <span className="paint-material-meta">
                m{surface.materialIndex} · {surface.width}×{surface.height}
              </span>
              {surface.changed && <span className="paint-material-badge">изменён</span>}
            </li>
          ))}
        </ul>
        {session.surfaces.current?.budgetHit && (
          <p className="paint-note" role="status">
            Много материалов: часть холстов уменьшена, чтобы не переполнить память вкладки.
          </p>
        )}
        {uvWarning && (
          <p className="paint-note paint-note-warning" role="status">
            {uvWarning}
          </p>
        )}
      </div>

      <div className="paint-versions">
        <h3>Версии</h3>
        {versionsError && <p className="paint-error">{versionsError}</p>}
        {!versionsError && versions.length === 0 && !loadingVersions && (
          <p className="paint-muted">Пока нет сохранённых версий.</p>
        )}
        {versions.length > 0 && (
          <ol className="paint-version-list">
            {versions.map((version) => (
              <li key={version.id ?? version.version}>
                <span className="paint-version-number">v{version.version}</span>
                <span className="paint-version-status">{statusLabel(version.status)}</span>
                {version.downloadUrl && (
                  <a href={version.downloadUrl} download={`baseColor-v${version.version}.png`}>
                    Скачать
                  </a>
                )}
              </li>
            ))}
          </ol>
        )}
      </div>

      {strokeDiagnostics.enabled && <StrokeDebugPanel />}
      <BrushPerfPanel modelId={modelId} triangleCount={triangleCount} />
    </section>
  );
}

/**
 * `?paintDebug=1` helper (step 6.5c-3c): shows how many strokes are recorded and
 * copies the last one as JSON to the clipboard. Numbers only, no images.
 */
function StrokeDebugPanel() {
  const state = useSyncExternalStore(strokeDiagnostics.subscribe, strokeDiagnostics.getSnapshot);
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle');
  const last = state.strokes.length > 0 ? state.strokes[state.strokes.length - 1] : null;

  return (
    <div className="paint-debug" data-testid="paint-debug-panel">
      <h3>Диагностика кисти</h3>
      <p className="paint-muted">
        Штрихов в буфере: {state.strokes.length}. Отпечатков в последнем:{' '}
        {last ? last.dabs.length + (last.dropped ? ` (+${last.dropped} сверх лимита)` : '') : 0}.
      </p>
      <button
        type="button"
        className="paint-tool"
        disabled={!last}
        onClick={() => {
          void strokeDiagnostics.copyLast().then((ok) => setCopied(ok ? 'ok' : 'fail'));
        }}
      >
        Скопировать диагностику последнего штриха
      </button>
      {copied === 'ok' && (
        <span className="paint-saved" role="status">
          JSON в буфере обмена
        </span>
      )}
      {copied === 'fail' && (
        <span className="paint-error" role="alert">
          Не удалось скопировать
        </span>
      )}
    </div>
  );
}

function statusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'Applied':
      return 'текущая';
    case 'Superseded':
      return 'архив';
    case 'Pending':
      return 'не загружена';
    case 'Failed':
      return 'ошибка';
    default:
      return '';
  }
}
