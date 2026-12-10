# ADR 0024: реальная обработка GLB — библиотека разбора, рендер превью, песочница

* Статус: принято
* Дата: 2026-12-09
* Шаг: 6.2 (замена фейкового процессора)
* Связанные: ADR 0004 (RabbitMQ), ADR 0009 (S3), ADR 0023 (топология/контракты), ADR 0014 (локальные декодеры во вьюере)

## Контекст

6.1 запустил конвейер с фейковым процессором (копия оригинала + PNG-заглушка). 6.2 должен
заменить его реальным: выдать статистику модели (`vertexCount`, `faceCount`,
`boundingBox`, `hasUv`) и превью-картинку, **не меняя контракт событий**. Вход —
недоверенный файл пользователя, поэтому разбор и рендер обязаны быть
изолированы, ограничены по времени/памяти и не иметь выхода в сеть.

## Решение (выбор измерением)

### Библиотека разбора: собственный парсер по GLB-контейнеру (`processing/glb.py`)

Замеры на стенде (Xeon E5-2667 v4; файлы генерируются скриптом, бинарей в
репозитории нет), `peak` — tracemalloc:

| Модель | свой (stdlib) | `pygltflib` | `trimesh` |
|---|---|---|---|
| cube (24 v) | 0.18 ms / 8 KiB | 20.1 ms / 247 KiB | 1.3 ms / 17 KiB |
| sphere 500k tris | **7.3 ms / 10.8 MiB** | 26.0 ms / 21.1 MiB | 14.0 ms / 25.8 MiB |
| texture 4096² (PNG) | 0.34 ms / 239 KiB | 21.6 ms / 506 KiB | 147 ms / 4.9 MiB |
| draco | 0.14 ms (статистика из accessors) | 13.2 ms, **декодирование невозможно** (`No module named 'DracoPy'`, значения — placeholder) | 1.8 ms (декодирует, если есть DracoPy) |
| meshopt | 0.13 ms | 14.1 ms | **`AssertionError`** (не поддерживает) |
| external URI | отклонён | загружает (URI игнорируется) | загружает |
| corrupt | отклонён | `AttributeError` | `ValueError` |

Свой парсер выбран потому, что:
1) **вдвое меньше памяти** на большой модели и на порядок быстрее на мелких;
2) **явно проверяет именно то, что нужно безопасности**: сигнатуру/версию/delta
   длины, типы чанков, границы `bufferViews`, **запрет `uri` в `buffers`/`images`**
   (ни сети, ни чтения локальных файлов), `extensionsRequired` по белому списку,
   лимиты на вершины/полигоны/меши/материалы/текстуры/размер и разрешение
   текстуры/глубину узлов/размер JSON-чанка (обход узлов с защитой от циклов);
3) нет зависимости от DracoPy/иных нативных модулей — сжатые модели декодирует
   three.js в рендерере, а наш парсер берёт статистику из accessors (для
   `KHR_draco_mesh_compression` — из декодированного результата рендерера).

`hasUv` считается по всем примитивам (`TEXCOORD_0/1`), `vertexCount`/`faceCount` —
по `accessors` с учётом `mode` (triangles/strip/fan), `boundingBox` — по
`accessor.min/max` и уточняется по фактическому bbox из рендерера.

### Рендер превью: headless Chromium 156 + three.js 0.187 (SwiftShader) через CDP

Замеры (рендер 512×512, WebP q=0.88, одиночный прогон; время — полный цикл
«старт браузера → рендер», память — суммарный PSS/RSS дерева процессов):

| Модель | Chromium+three.js | pyrender+OSMesa | pyrender+EGL |
|---|---|---|---|
| cube | 0.2–2.0 s | 0.47 s | `EGL_NOT_INITIALIZED` |
| sphere 500k tris | 2.2 s | 0.49 s | — |
| texture PNG 128² | 0.19 s | 0.40 s | — |
| draco | 0.27 s (локальный декодер) | «декодировано нулями» | — |
| meshopt | 0.24 s (локальный декодер) | **не поддерживает** | — |
| texture 4096² | 1.5 s | 0.93 s / 832 MiB | — |
| пиковое дерево, cube | ~590 MiB | ~1.1 GiB (maxrss) | — |
| пиковое дерево, 500k/4096² | ~800 MiB | 1.1 GiB | — |
| размер образа | **1.29 GB** (python:3.12-slim + chromium + deps) | 888 MB (+apt OSMesa/GL, networkx-пин) | тот же |
| надёжность (10× cube) | **10/10**, avg 269 ms | 10/10, avg 53 ms | 0/10 |

Выбран Chromium + three.js, потому что:
* **превью рисуется тем же кодом, что и вьюер SPA** (те же `three` 0.187,
  hemisphere+directional свет, фон `#0d0d12`, камера по bbox как в
  `ModelCameraFit`) — превью и редактор не расходятся визуально;
* **Draco/Meshopt — бесплатно, локальными декодерами** (те же файлы, что во
  вьюере): pyrender/meshopt не умеет вовсе, а требование «поддержать сжатые
  модели» без этого выполнить нельзя;
* pyrender+OSMesa проигрывает по памяти на больших текстурах и требует пина
  `networkx` (ломался на Python 3.12), EGL в контейнере не инициализируется;
* Blender headless не рассматривался всерьёз: другой шейдинг (превью не будет
  совпадать с вьюером) и образ заметно больше; измерение не проводилось.

Реализация (ADR-конформные детали):
* образ пинится тегом `python:3.12-slim` + apt-chromium (версия Debian фиксируется
  дигестом базового образа; `CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium`);
* Chromium запускается **с `--no-sandbox`** (в контейнере без `CAP_SYS_ADMIN`/
  unprivileged userns zygote-песочница не стартует — проверено: «Failed to move to
  new namespace: Operation not permitted»). Компенсации: пользователь `app` (uid
 10001), `read_only: true`, `cap_drop: ALL`, `no-new-privileges:true`, tmpfs для
  `/tmp` и `/dev/shm`, внутренняя сеть без выхода наружу, жёсткий таймаут,
  `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` (внешние URI
  неразрешимы даже на уровне DNS), `--js-flags=--max-old-space-size=512`;
* страница рендера — **собственный статический `assets/render.html`** без внешних
  ресурсов: three.js/Draco-декодеры отдаёт локальный HTTP-сервер на `127.0.0.1`
  (только `/index.html`, `/three/**`, `/draco/**`, `/model.glb`), вход модели —
  blob из байтов, загруженных воркером; `THREE.LoadingManager.setURLModifier`
  режет любой другой URL (даже если бы валидатор пропустил `uri`).

### Песочница (недоверенный ввод)

| Риск | Мера |
|---|---|
| Гигантский файл | `sizeBytes` из события → лимит; потоковая загрузка из S3 с контролем байт (`MAX_PROCESSING_BYTES`) |
| Взрыв памяти на разборе | разбор в отдельном процессе с `RLIMIT_AS` (`PARSER_MEMORY_LIMIT_MB`, по умолчанию 512 МБ) |
| Зависание/креш на разборе или рендере | отдельный процесс + `PROCESSING_TASK_TIMEOUT_SECONDS` (120 с в проде, 240 с на стенде) с `SIGKILL` всей группы процессов |
| Креш Chromium на старте (наблюдался под нагрузкой) | один автоматический повтор рендерa (только для «нет результата», не для проблем модели) |
| Лимиты структуры | `MAX_VERTICES`, `MAX_POLYGONS`, `MAX_MESHES`, `MAX_MATERIALS`, `MAX_TEXTURES`, `MAX_TEXTURE_BYTES`, `MAX_TEXTURE_DIMENSION`, `MAX_NODE_DEPTH`, `MAX_GLTF_JSON_BYTES` |
| Внешние URI / сеть | запрет `uri` в JSON + `setURLModifier` + DNS-блок + `processing-net` (`internal: true`) |
| Временные файлы | только tmpfs (`/tmp`, `/dev/shm`), каталог задачи удаляется в `finally` |
| Кража ресурсов | `cpus: 4.0`, `mem_limit: 3g`, `pids_limit: 512` (на стенде — 8 CPU/1024 pids) |
| Poison-сообщение | `InvalidEventError` → `nack(requeue=False)` → DLQ без повторов |

**Коды ошибок** (контракт `contracts/events/failure-codes.json`): `not_glb`,
`corrupt`, `limits_exceeded`, `unsupported_extension` (с именем расширения),
`unsupported_compression`, `timeout`, `render_failed`, `internal` (+ уже
существовавшие у Models: `size_mismatch`, `missing_object`, `enqueue_failed`,
`processing_timeout`). Неретраибельные (409 на `/retry`): `not_glb`,
`size_mismatch`, `corrupt`, `limits_exceeded`, `file_too_large`, `limit_exceeded`,
`unsupported_extension`, `unsupported_compression`.

### Результаты в S3 и контракт

* `{ownerId}/{modelId}/processed/model.glb` — копия исходного GLB (v1 намеренно
  не нормализует файл: содержимое пользователя не меняется);
* `{ownerId}/{modelId}/preview/preview.webp` — WebP 512×512 (в 6.1 был PNG);
* `ModelProcessed` дополнен **опциональным** `hasUv` (совместимо: Models не
  падает, если поля нет; записывается в `Model.HasUv`, DTO отдаёт
  `hasUv`, `gen:api:check` зелёный);
* идемпотентность: повторная доставка перезаписывает те же ключи (тест
  `test_worker_idempotent_redelivery_overwrites_same_s3_keys`);
* `ack` — только после записи **обоих** объектов и публикации результата.

### Параллелизм и наблюдаемость

`PROCESSING_PREFETCH=1` (одна задача на воркер, конфиг). В лог пишется
`model_processed`/`model_processing_failed` с `download_ms`, `parse_ms`,
`render_ms`, `upload_ms`, `total_ms`, `input_bytes`, счётчиками и `result`.

## Измерения производительности (нагрузочная проверка 6.2)

Стенд (4 CPU у воркера, тот же хост), последовательные загрузки куба:

* 21 модель подряд: **21/21 `Ready`**, `total_ms` 2.3–2.5 с на модель
  (download ~6 мс, parse ~235 мс, render ~2.0 с, upload ~17 мс);
* 8 одновременных загрузок: **8/8 `Ready`** (очередь обрабатывается по одной);
* `make e2e`: **106 passed / 3 skipped** (включая новый `processing.spec.ts`:
  реальное превью, Draco, остановленный воркер, битый файл, удаление во время
  обработки).

## Последствия

* Процессор стал CPU-bound (Software WebGL, ~2 с на простое превью). Для
  продакшна это приемлемо при `prefetch=1`; масштабирование — репликами воркера
  (каждая остаётся «одна задача за раз»).
* Полный параллельный e2e-прогон создаёт очередь: ~60 загрузок на один
  последовательный воркер. Стенд получил отдельный бюджет (8 CPU, 240 с задача,
  `workers: 3`) и таймауты тестов; остаточная связанность описана в TD-48.
* `--no-sandbox` — осознанный компромисс контейнерной модели; при появлении
  возможности (userns/CAP_SYS_ADMIN) флаг снимается одной строкой
  (`CHROMIUM_NO_SANDBOX=false`).
* Реальный рендер зависит от `chromium` в образе: обновление базового образа —
  отдельное решение (проверять `processing.spec.ts` + pytest).

## Поправка 6.3 (2026-12-09): ассеты из npm при сборке, ретраи, наблюдаемость

1. **Ассеты three.js больше не лежат в git.** В релизе 6.2 ~2.6 МБ (three +
   Draco/Meshopt) были закоммичены в `services/processing/src/processing/assets/three`.
   Теперь их получает **build-stage образа** (`FROM node:... AS three-assets` →
   `npm ci` по `frontend/package.json` + `frontend/package-lock.json`) и копирует
   в `/app/three-assets` (`THREE_ASSETS_DIR`). Сеть нужна только на сборке
   образа, во время работы контейнер ничего не скачивает. Для локальных прогонов
   тот же набор копирует `services/processing/scripts/sync-three-assets.mjs` из
   `frontend/node_modules/three`; каталог в `.gitignore`.
   Рассинхрон версий ловит `scripts/check-three-version.mjs` (в `make verify`) и
   pytest-тест `test_three_assets_match_the_frontend_lockfile`.
2. **Ретраибельность кодов** закреплена контрактом
   `contracts/events/failure-codes.json`: повторяемые (`timeout`,
   `render_failed`, `internal`, `processing_error`, `renderer_unavailable`,
   `enqueue_failed`, `processing_timeout`) → кнопка «Повторить» есть; постоянные
   (`not_glb`, `corrupt`, `limits_exceeded`, `file_too_large`, `limit_exceeded`,
   `unsupported_extension`, `unsupported_compression`, `size_mismatch`) → кнопки
   нет, сервер отвечает 409 с `failureCode`. Согласованность проверяют
   C#-тест, vitest и pytest.
3. **Наблюдаемость без внешних систем.** `/health/ready` Processing отдаёт
   `broker`, `s3`, `three_version`, `renderer_assets` и счётчики
   (`metrics.processed/failed/failed_by_code/average_processed_ms/tasks`);
   с той же периодичностью (`PROCESSING_METRICS_INTERVAL_SECONDS`) сводка
   пишется строкой `event=processing_metrics`. Логи задач несут `modelId` и
   `correlationId`. Глубина очередей и DLQ — `make queues` (dev, management API),
   осиротевшие объекты — `make audit-storage` (только отчёт).
4. **Защитный клапан памяти:** `PROCESSING_MAX_TASKS` (>0) завершает воркер
   после N задач (событие `processing_worker_recycling`), restart-политика
   поднимает свежий процесс. По умолчанию 0 — выключено.
5. **TEMP-режим удалён** (`MODELS_FINALIZE_WITHOUT_PROCESSOR`,
   `ISynchronousFinalizer`, серверный SVG-превью): единственный путь —
   асинхронный. Стенд Models-тестов использует тестовый процессор
   (`services/models/tests/TestProcessor.cs`) и реальный брокер.
