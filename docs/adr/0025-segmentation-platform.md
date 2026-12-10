# ADR 0025: Платформа сегментации 3D-моделей — реестр алгоритмов и воркеры на очередь

- **Статус:** проектное предложение (2026-12-09, задача C). Кода нет: это
  контракт, который нужно подтвердить до реализации. Реализация — отдельные
  шаги после Фазы 6 (`IMPLEMENTATION_PLAN.md`).
- **Контекст:** пользователь должен уметь выделять части модели
  (мебель/материалы/детали) и работать с ними: смотреть классы во вьюере,
  красить по классу (Paint, ADR 0010), в перспективе — обучать/применять свои
  модели. Алгоритмов много и они разнородны (эвристики, классические CV,
  обученные сети, в будущем — пользовательские). Нужна платформа, где алгоритм
  — «плагин» с манифестом, а не код внутри монолита.
- **Связанные решения:** ADR 0006 (AI — отдельная задача, v1 — заглушка),
  ADR 0004/0023 (RabbitMQ: топология, права, идемпотентность), ADR 0009 (S3),
  ADR 0010 (Paint), ADR 0024 (Processing: изоляция, лимиты, sandbox),
  TD-49 (изоляция рендера — предусловие деплоя).

## Контекст

Что уже есть и переиспользуется:

- **Processing** — образец воркера: читает `<queue>.inbox`, скачивает вход из
  S3, считает в изолированном процессе, пишет результат в S3, публикует
  событие, `ack` только после записи; `/health/live|ready`; лимиты и таймауты.
- **Contracts** — JSON Schema в `contracts/events/` + C#-records в
  `contracts/dotnet/` + `message-types.json` (единый источник `MT-MessageType`),
  `failure-codes.json` (коды и их ретраибельность).
- **Models** — владелец статусов моделей (ADR 0005), Outbox и консьюмеры с
  идемпотентностью (6.1), presigned-загрузка (ADR 0021).
- **Frontend** — вьюер (three.js), флаг `hasUv` (6.2), превью, polling статусов.

Ограничения, определившие решение:

1. Алгоритмы — **недоверенный код** (даже «свои» тянут сторонние библиотеки:
   torch, cv2, point-cloud). Компромисс алгоритма не должен давать доступ к БД,
   JWT или другим сервисам.
2. Алгоритмы требуют **разных ресурсов**: часть — CPU-эвристики (секунды),
   часть — GPU (десятки секунд и гигабайты VRAM). Один пул «на всех» невозможен.
3. Результат должен быть **воспроизводим**: (алгоритм, версия, параметры, вход)
   → один и тот же результат (хеш входа + зафиксированные версии).
4. Долгие операции нельзя делать синхронно (AGENTS.md §10) и нельзя
   блокировать очередь обработки моделей.

## Решение

### 1. Реестр алгоритмов: манифест — источник истины

Алгоритм описывается файлом `manifest.json` в своём каталоге
(например `services/seg-<id>/manifest.json`). Каталог манифестов монтируется в
сервис-каталог **read-only**; БД для реестра не нужна — реестр это файлы,
проверенные схемой.

```jsonc
{
  "id": "room-parts",                 // [a-z0-9-], уникален
  "version": "1.2.0",                 // semver; неизменяем после релиза
  "title": "Разбор помещения на части",
  "description": "Делит мебель и архитектуру на 12 классов.",
  "license": "Apache-2.0",            // лицензия кода
  "attribution": "Weights: XYZ (CC-BY-4.0)", // лицензия обученных весов
  "image": "ghcr.io/3dpaint/seg-room-parts:1.2.0", // образ воркера
  "queue": "room-parts.inbox",         // своя очередь (см. §2)
  "inputs": {
    "kind": "mesh",                    // glb | mesh | renders | image-set
    "requiresUv": false,
    "requiresNormals": true,
    "maxVertices": 2000000
  },
  "paramsSchema": {                    // JSON Schema: SPA строит форму
    "type": "object",
    "properties": {
      "classes": { "type": "integer", "minimum": 2, "maximum": 64,
                   "default": 12, "title": "Число классов" }
    },
    "additionalProperties": false
  },
  "outputs": {
    "topology": "faces",               // vertices | faces
    "labels": "uint32",
    "classes": true,                   // справочник классов обязателен
    "colors": true,
    "preview": "webp"                  // опционально
  },
  "requirements": {
    "cpu": 2, "memoryMb": 4096, "gpu": false,
    "expectedSecondsPerMillionVertices": 8,
    "maxSeconds": 600
  }
}
```

- Схема манифеста (`contracts/segmentation/manifest.schema.json`) проверяется
  **в CI и при старте каталога**: невалидный манифест — ошибка запуска, а не
  «алгоритм загадочно пропал».
- API каталога добавляет вычисляемые поля: доступность (есть ли воркер и
  очередь), поддерживает ли развёртывание GPU, предполагаемое время для
  конкретной модели.
- Версия манифеста неизменяема: правка алгоритма = новая версия + новый образ.
  Старые версии остаются в реестре, пока на них ссылаются задания.

### 2. Воркер на алгоритм и своя очередь

Шаблон тот же, что у Processing (ADR 0024):

- один контейнер = один алгоритм одной версии; образ пиннится тегом с версией;
- **своя очередь** `<algorithmId>.inbox` + `<algorithmId>.inbox.dlq`
  (topology объявляется в `infra/rabbitmq/definitions.template.json` при
  регистрации алгоритма; пользователь `seg-<id>` имеет права только на свою
  очередь);
- вход — скачивание из S3 по `inputKey` (никогда не по сети из чужих сервисов);
- выход — `result.json` (+ опционально `preview.webp`) в S3, затем событие;
- `ack` только после записи результата; постоянные ошибки → `SegmentationFailed`
  + `ack`, отравленное сообщение → `nack` без requeue (в DLQ);
- `/health/live|ready` (`ready` = брокер + S3 + зависимости алгоритма);
- лимиты: CPU, память, `pids`, `maxSeconds`, GPU-квота; сеть — только S3 и
  брокер (internal network), внешний DNS/egress запрещены.

Почему своя очередь: разная пропускная способность и железо (CPU-эвристики и
GPU-модели не должны ждать друг друга), независимый деплой и рестарт, изоляция
«шумного» алгоритма, отдельные DLQ.

### 3. События (контракты)

```jsonc
// SegmentationRequested
{ "eventId": "uuid", "jobId": "uuid", "modelId": "uuid", "ownerId": "uuid",
  "algorithmId": "room-parts", "algorithmVersion": "1.2.0",
  "params": { "classes": 12 }, "inputKey": "owner/model/processed/model.glb",
  "inputHash": "sha256:...", "requestedAt": "2026-12-09T10:00:00Z",
  "correlationId": "uuid" }

// SegmentationCompleted
{ "jobId": "uuid", "modelId": "uuid", "ownerId": "uuid",
  "algorithmId": "room-parts", "algorithmVersion": "1.2.0",
  "resultKey": "owner/model/segmentation/<jobId>/result.json",
  "classes": [{ "id": 3, "name": "столешница", "color": "#8A2BE2" }],
  "metrics": { "runtimeMs": 8123, "vertices": 48211, "faces": 96210,
               "memoryPeakMb": 1830 },
  "finishedAt": "..." }

// SegmentationFailed
{ "jobId": "uuid", "modelId": "uuid", "code": "gpu_unavailable",
  "reason": "...", "retryable": false, "finishedAt": "..." }
```

- Имена — `urn:message:ThreePaint.Contracts.Events:SegmentationRequested` и т.д.
  (единый стиль 6.1, `contracts/events/message-types.json`).
- `SegmentationRequested` публикуется Models через **Outbox** (в одной
  транзакции с созданием задания) в обменник `3dpaint` с routing key
  `algorithmId` → очередь этого алгоритма.
- Коды ошибок добавляются в общий словарь: `gpu_unavailable`,
  `algorithm_not_found`, `algorithm_version_mismatch`, `params_invalid`,
  `input_too_large`, `unsupported_topology`, `timeout`, `oom`, `internal`
  (ретраибельность — по правилу 6.2: постоянные → `Failed` без «Повторить»).

### 4. Сущность `SegmentationJob` (Models DB)

| Поле | Тип | Комментарий |
|---|---|---|
| Id | uuid (PK) | совпадает с `jobId` |
| ModelId | uuid (FK, index) | владелец проверяется через модель |
| OwnerId | uuid | денормализация для прав и запросов |
| AlgorithmId / AlgorithmVersion | text | зафиксированы на момент создания |
| ParamsJson | jsonb | валидированы по `paramsSchema` до записи |
| InputKey / InputHash | text | вход и его хеш (воспроизводимость) |
| ParamsHash | text | кэш-ключ вместе с `InputHash` |
| ResultKey | text null | заполняется при `Completed` |
| ClassesJson | jsonb null | справочник классов (вьюеру не нужно читать S3) |
| Status | enum | `Queued / Running / Succeeded / Failed / Cancelled` |
| FailureCode / FailureReason | text null | |
| CreatedAt / StartedAt / FinishedAt | timestamptz | |
| MetricsJson | jsonb null | время, память, вершины/грани |

Индексы: `(ModelId, CreatedAt desc)`, `(OwnerId, Status)`, уникальный
`(ModelId, AlgorithmId, AlgorithmVersion, InputHash, ParamsHash)` — повторный
запуск с теми же параметрами переиспользует результат (кэш) вместо нового счёта.

Отдельная таблица реестра не нужна (§1).

### 5. API (Models; владелец модели)

| Метод | Путь | Ответ |
|---|---|---|
| GET | `/api/segmentation/algorithms` | каталог: `id, version, title, description, paramsSchema, requirements, expectedSeconds(modelId?), available, requiresGpu, license` |
| POST | `/api/models/{id}/segmentations` | `{algorithmId, algorithmVersion, params}` → `202 {jobId, status}`; ошибки `409 model_not_ready`, `409 segmentation_requires_uv`, `400 params_invalid`, `429 quota_exceeded` |
| GET | `/api/segmentations/{jobId}` | статус + `classes`/метрики (без presigned URL) |
| GET | `/api/models/{id}/segmentations` | история заданий модели (пагинация как у моделей) |
| GET | `/api/segmentations/{jobId}/result` | presigned GET на `result.json` (+ `preview`) |
| DELETE | `/api/segmentations/{jobId}` | отмена: `Queued → Cancelled` (событие `SegmentationCancelled`); `Succeeded` → удаление результата из S3 |

Права: только владелец модели. Квоты: `SEGMENTATION_MAX_ACTIVE_PER_USER`
(например 3) активных задания и `SEGMENTATION_MAX_PER_MODEL` в сутки; превышение
— `429` с понятным текстом (это часть UX, а не сбой сервиса).

### 6. Формат результата (`result.json`)

```jsonc
{
  "schemaVersion": 1,
  "modelId": "uuid",
  "algorithmId": "room-parts", "algorithmVersion": "1.2.0",
  "inputHash": "sha256:...",
  "topology": "faces",                // по чему индексируются метки
  "labelsEncoding": "uint32-base64",  // тип + упаковка, явно
  "labels": "AAECAwQ=…",              // длина == число вершин/граней
  "classes": [
    { "id": 0, "name": "фон", "color": "#1b1b22", "count": 12034 },
    { "id": 3, "name": "столешница", "color": "#8A2BE2", "count": 812 }
  ],
  "metrics": { "runtimeMs": 8123, "vertices": 48211, "faces": 96210, "memoryPeakMb": 1830 },
  "createdAt": "2026-12-09T10:00:08Z"
}
```

- **Метки**: `uint32` (запас по классам; для больших мешей допускается
  `labelsEncoding: "uint32-rle"` — выбирает алгоритм, формат фиксируется полем).
  Порядок индексов задаётся `topology` и совпадает с порядком в примитивах
  glTF **того самого** `inputHash` — иначе результат бессмыслен, и это
  зафиксировано в контракте.
- **Размер**: 1 млн граней ≈ 4 МБ до gzip; хранить с `Content-Encoding: gzip`,
  лимит `SEGMENTATION_MAX_RESULT_BYTES` (например 64 МБ).
- **Хранение**: `{ownerId}/{modelId}/segmentation/{jobId}/result.json`
  (+ `preview.webp`), бакет/регион — из конфигурации (ADR 0009). Удаление модели
  удаляет и эти объекты; сироты видны в `make audit-storage`.

### 7. Регистрация алгоритма (от файла до запуска)

1. Разработчик добавляет `services/seg-<id>/` с `manifest.json`, `Dockerfile` и
   воркером; CI проверяет манифест схемой и собирает образ с тегом версии.
2. Деплой: каталог манифестов монтируется в каталог-сервис (read-only) и/или
   образ публикуется в реестр; topology очереди добавляется в
   `infra/rabbitmq/definitions.template.json` (генератор `render-definitions.sh`,
   как в 6.0) и применяется при `make up`.
3. Воркер поднимается отдельным сервисом (`compose.yml` + профиль `seg`);
   `ready` = брокер + S3 + (для GPU) доступность устройства.
4. Обнаружение: каталог читает манифесты при старте и периодически (или по
   `SIGHUP`); «доступность» = манифест есть **и** очередь существует **и**
   воркер отвечает на `ready` (в dev — по счётчику потребителей management API;
   в проде — heartbeat-очередь, чтобы не зависеть от management-порта).
5. Пользовательский код (загрузка своего алгоритма) в v1 **не поддерживается** —
   это отдельное решение с другим периметром безопасности.

### 8. Версионирование

- `algorithmId` + `algorithmVersion` пишутся в задание, событие и результат; UI
  показывает версию рядом с названием.
- Обновление алгоритма — новая версия (очередь остаётся на `algorithmId`, если
  воркер совместим; при несовместимости — новый `algorithmId` или отдельная
  очередь `<id>-v2.inbox`, что отражено в манифесте).
- Результат старой версии остаётся валидным: он привязан к своей версии и
  `inputHash`. Сравнение результатов между версиями — задача аналитики, не
  платформы.

### 9. Безопасность и изоляция

| Угроза | Мера |
|---|---|
| Алгоритм читает чужие данные | вход только по `inputKey` из своего задания; права S3 ограничены префиксом задания (чтение входа, запись результата) |
| Алгоритм ходит в интернет (эксфильтрация, докачка весов) | сеть `seg-net` (internal): только S3 и брокер; DNS/egress заблокированы для остального; веса — в образе или во внутреннем хранилище |
| Алгоритм исчерпал CPU/RAM | `cpus`, `mem_limit`, `pids_limit`, `maxSeconds`, `RLIMIT`-обёртка; GPU — `nvidia.com/gpu` квота + `CUDA_VISIBLE_DEVICES` |
| Алгоритм «съел» очередь | своя очередь, prefetch 1, DLQ; постоянные коды не ретраятся |
| Вредоносный код внутри контейнера | non-root, read-only rootfs, `cap_drop: ALL`, `no-new-privileges`, tmpfs; перед публичным запуском — обязательное усиление изоляции (TD-49: userns/seccomp, отдельный хост или gVisor) |
| Подмена результата | `jobId`/`modelId` в результате + проверка соответствия ключа и задания перед приёмом события |

### 10. Выбор алгоритма пользователем

- Список из `GET /api/segmentation/algorithms`: описание, требования,
  **предполагаемое время** для конкретной модели
  (`expectedSecondsPerMillionVertices × vertices`), пометки «GPU», «без UV не
  работает», лицензия весов (атрибуция обязательна — показываем).
- Форма параметров строится из `paramsSchema` (JSON Schema → компоненты
  дизайн-системы); валидация на клиенте и на сервере.
- Ресурсная цена показывается честно (время, CPU/GPU, память), но без
  внутренних деталей: «≈15 с, GPU».
- Несколько алгоритмов: задания независимы; UI показывает список результатов по
  модели и позволяет включить любой слой (§11).

### 11. Показ результатов во вьюере и связь с Paint

- **Слой во вьюере**: цвет вершин/граней по классам (`BufferAttribute` цвет),
  легенда (классы, цвета, количество), переключатель «показать/скрыть»,
  прозрачность, «только выбранный класс». Слой рисуется поверх материала и не
  меняет исходный GLB.
- **Несколько результатов**: в v1 включён один слой за раз (сравнение
  переключением); одновременные слои — после v1.
- **Paint**: «залить класс цветом» пишет в текстуру (ADR 0010 §12): сегментация
  остаётся данными, Paint — растром; обратной зависимости (Paint создаёт
  сегментацию) нет.

### 12. Шаблон `services/seg-example` (проектное предложение, код не писать)

```
services/seg-example/
├── manifest.json          # id: "example-random", version 0.1.0, inputs.kind: mesh
├── Dockerfile             # python:3.12-slim, non-root, read-only rootfs, без сети
├── pyproject.toml         # aio-pika, boto3, structlog
├── README.md
└── src/seg_example/
    ├── __init__.py
    ├── config.py          # AMQP_URL, S3_*, QUEUE, params
    ├── main.py            # консьюмер example-random.inbox, /health
    └── algorithm.py       # random_labels(vertex_count, class_count, seed)
```

```jsonc
// services/seg-example/manifest.json (эскиз)
{
  "id": "example-random", "version": "0.1.0",
  "title": "Пример: случайная сегментация",
  "description": "Заглушка для проверки платформы: случайные классы по вершинам. Не для продакшена.",
  "license": "Apache-2.0", "image": "ghcr.io/3dpaint/seg-example:0.1.0",
  "queue": "example-random.inbox",
  "inputs": { "kind": "mesh", "requiresUv": false, "requiresNormals": false, "maxVertices": 1000000 },
  "paramsSchema": { "type": "object",
    "properties": { "classCount": { "type": "integer", "minimum": 2, "maximum": 16, "default": 6 } } },
  "outputs": { "topology": "vertices", "labels": "uint32", "classes": true, "colors": true, "preview": null },
  "requirements": { "cpu": 1, "memoryMb": 512, "gpu": false,
    "expectedSecondsPerMillionVertices": 1, "maxSeconds": 60 }
}
```

```python
# эскиз, НЕ код: логика воркера-заглушки
async def handle(message: SegmentationRequested) -> None:
    glb = await storage.download(message.input_key)
    vertex_count = parse_glb(glb).vertex_count      # тот же stdlib-парсер, что в 6.2
    labels = random_labels(vertex_count, seed=message.job_id, classes=params["classCount"])
    result_key = f"{owner}/{model}/segmentation/{job_id}/result.json"
    await storage.put_json(result_key, build_result(labels, topology="vertices"))
    await broker.publish(SegmentationCompleted(job_id=..., result_key=result_key, ...))
    await message.ack()                              # только после записи
```

Польза шаблона: (1) проверка всей платформы без ML; (2) эталон структуры
манифеста и воркера; (3) e2e-тест «запустил → получил слой» на любом стенде.

### 13. Миграции, контракты, конфигурация

- Миграция Models: `SegmentationJob` (+ индексы §4).
- Контракты: `segmentation-requested|completed|failed|cancelled.schema.json`,
  C#-records в `contracts/dotnet/Events/`, `message-types.json`,
  `contracts/segmentation/manifest.schema.json`,
  `contracts/segmentation/result.schema.json`.
- RabbitMQ: очередь + DLQ на алгоритм, права `seg-<id>`
  (`definitions.template.json`, `render-definitions.sh`).
- Конфиг: `SEGMENTATION_MAX_ACTIVE_PER_USER`, `SEGMENTATION_MAX_PER_MODEL`,
  `SEGMENTATION_MAX_RESULT_BYTES`, `SEGMENTATION_JOB_TTL_HOURS`,
  `SEGMENTATION_REGISTRY_DIR` — в `infra/env/.env.example` с комментариями.
- Наблюдаемость (как в 6.3): `/health/ready` воркера, счётчики заданий по
  алгоритмам (время, ошибки по кодам), глубина очередей через `make queues`,
  аудит сирот через `make audit-storage`, раздел «сегментация» в RUNBOOK.

### 14. Оценка работ (по срезам)

1. **Срез 1 — платформа на заглушке**: схема манифеста + каталог + `seg-example`
   + события + `SegmentationJob` + API создания/статуса + слой во вьюере по
   случайным классам + e2e. Models M, infra M, Frontend M, seg-example S.
2. **Срез 2 — первый реальный алгоритм** (эвристика по геометрии или открытая
   модель): воркер + превью + метрики + квоты; алгоритм M/L (зависит от модели),
   платформа S.
3. **Срез 3 — UX**: список алгоритмов с оценками, форма параметров, история
   заданий, легенда и переключатели слоёв, «залить класс в Paint»; Frontend L.
4. **Срез 4 (опционально)**: GPU-профиль и квоты, пользовательские алгоритмы
   (отдельный периметр), сравнение результатов.

Критерий готовности среза 1: на чистом стенде `make up` пользователь запускает
`example-random`, задание проходит `Queued → Running → Succeeded`, во вьюере
появляется цветной слой с легендой, результат лежит в S3 по контрактному ключу,
повторный запуск с теми же параметрами не считает заново, ошибка алгоритма
приводит к `Failed` с кодом (без бесконечных ретраев).

### 15. Риски

| Риск | Мера |
|---|---|
| Разнородные алгоритмы ломают единый контракт | манифест + схемы результата; несовместимость = новая версия или новый `algorithmId` |
| GPU-алгоритмы на CPU-стенде | `requirements.gpu` в манифесте, `available:false` в каталоге, отказ `gpu_unavailable` до постановки задания |
| Долгие задания «висят» | `maxSeconds`, таймаут-свип в Models (как 6.1 для моделей), `Failed(timeout)` |
| Недоверенный код | изоляция §9 (+ TD-49 как предусловие публичного запуска) |
| Результат не совпадает с топологией (модель переобработана) | `inputHash` в задании и результате; при несовпадении результат помечается устаревшим |
| Большие результаты (миллионы граней) | лимит байт, gzip, RLE, потоковая запись |
| Очереди не объявлены под новый алгоритм | генерация topology из манифестов на шаге деплоя + проверка при старте воркера |
| Утечка/кража весов | веса в закрытом образе или внутреннем хранилище; лицензии фиксируются в манифесте |

### 16. Тесты

- **Контракты**: JSON Schema ↔ C# records ↔ pydantic (как 6.1/6.2), включая
  `manifest.schema.json` и `result.schema.json`; `message-types.json`.
- **Models**: создание задания (параметры, права, квоты), Outbox в одной
  транзакции, идемпотентность консьюмеров, переиспользование результата по
  `InputHash + ParamsHash`, таймаут-свип, отмена, удаление модели → нет сирот.
- **Воркер (`seg-example`)**: `ack` только после записи; постоянная ошибка →
  `Failed` + `ack`; отравленное сообщение → DLQ; `ready` отражает S3/брокер;
  лимиты памяти и времени срабатывают.
- **Frontend**: каталог и форма параметров из JSON Schema; легенда и
  переключение слоя; статусы задания и polling; отказ при `requiresUv` и
  `gpu_unavailable`.
- **E2E (стенд)**: `seg-example` → слой виден и меняет кадры (сравнение
  пикселей, как 3c.7b-4), повторный запуск мгновенный (кэш), вторая вкладка
  видит тот же результат, ошибка → понятный статус.
- **Нагрузка**: 10 заданий на одной модели (очередь и квоты), результат на
  2 млн граней (память воркера, время).

### 17. Открытые вопросы → `docs/design/SEGMENTATION_QUESTIONS.md`

Язык/фреймворк алгоритмов; GPU и железо; обязательные входы/выходы; целевое
время; интерактивный режим («кликни и сегментируй») против пакетного; хранение и
версионирование весов; лицензии моделей и датасетов; нужен ли пользовательский
код алгоритмов; объём истории заданий.
