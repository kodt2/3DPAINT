# ADR 0021: presigned-загрузка напрямую в S3 и механизм ограничения размера (шаг 5.2)

- **Статус:** принято (2026-11-29, шаг 5.2)

## Контекст

До 5.2 загрузка шла v1-путём: браузер → Gateway → Models (multipart) →
Models пишет объект в S3. Тело файла проходит через два сервиса, а
лимит `MAX_UPLOAD_BYTES` (100 MiB) держит память/потоки прокси.
ARCHITECTURE.md предписывает целевой путь: **браузер кладёт файл
напрямую в S3 по presigned PUT**, а сервис Models только управляет
состоянием модели. Задача шага 5.2 — этот путь, **только на стороне
сервера** (SPA и удаление v1-эндпоинта — шаг 5.3).

Вопрос, заставивший сделать отдельное решение: presigned PUT **не
ограничивает размер объекта**. Варианты:

- **(a) Presigned POST policy с `content-length-range`** — исследовано
  live на SeaweedFS 4.54: политика принимает условия, но
  `content-length-range`/`content-length`/`Content-Type` в условиях
  **не поддерживаются** (проверено запросом: условие игнорируется).
  Отклонено.
- **(b) Подписать `Content-Length` в presigned PUT** — SeaweedFS 4.54
  **не проверяет** неподписанный/неподтверждённый `Content-Length`:
  PUT с другим фактическим размером принимается (live-проверка).
  Подписать его «в лоб» нельзя: браузер сам управляет
  `Content-Length`, и расхождение с подписанным значением ломало бы
  запрос. Отклонено.
- **(c) Проверка на `complete` + очистка** — выбрано (см. ниже).

Дополнительно: `size_bytes` в БД писался из `IFormFile` и никогда не
сверялся с объектом (TD-32) — 5.2 закрывает это измерением объекта.

## Решение

### 1. Эндпоинты (контракт аддитивный, v1-эндпоинт не тронут)

- `POST /api/models` (JSON `{name, fileName, sizeBytes, contentType}`,
  JWT): создаёт `Model(Status=Pending)` и возвращает `201`
  `{id, uploadUrl, headers, expiresAt}`. `uploadUrl` — presigned PUT
  против **публичного** S3-эндпоинта; ключ объекта
  `{ownerId}/{modelId}/original/{sanitizedName}` строится **только на
  сервере** (клиент ключ не передаёт и не видит).
- `POST /api/models/{id}/complete` (JWT):
  - объект есть, размер совпадает, GLB-заголовок валиден →
    `Pending→Uploaded→Processing→Ready` (TEMP до Фазы 6 — см. §6) и
    `200 {id, status}`; `size_bytes` := **фактический** размер объекта
    (закрывает TD-32);
  - модель уже `Uploaded/Processing/Ready` → идемпотентный `200` с
    текущим статусом;
  - модель `Failed` → `409` с причиной;
  - объекта нет → `409`, модель остаётся `Pending` (повторный
    `complete` допустим, пока cleanup её не удалил);
  - объект крупнее заявленного / не GLB → `Failed` + **удаление
    объекта из S3** + `422 ProblemDetails`;
  - чужой/несуществующий `id` → `404` (owner-check в SQL, IDOR-безопасно).
- `GET /api/models`, `GET /api/models/{id}`, `DELETE /api/models/{id}`:
  `Pending`/`Failed` видны со статусом, но без `downloadUrl`;
  `Ready` — как раньше; `DELETE` работает для любого статуса и удаляет
  объект, если он есть.

### 2. Валидация на create (400) и лимиты

- `name`: непустой, ≤ 255, без управляющих символов (хранится как есть
  и показывается в UI).
- `fileName`: санитизация — только базовое имя (без путей), NFC-норма,
  управляющие символы удаляются, ≤ 255; расширение — только из конфига
  (`Upload:AllowedExtensions`, дефолт `.glb`).
- `sizeBytes`: `0 < sizeBytes ≤ MaxUploadBytes` (`MAX_UPLOAD_BYTES`).
- `contentType`: строгий regex MIME-типа (в S3 не передаётся — SeaweedFS
  хранит объект как `application/octet-stream` независимо, §5).
- Квота: не более `PresignedUpload:PendingQuota` (дефолт 20) моделей в
  `Pending` на владельца, иначе `429 ProblemDetails` (мягкая защита от
  накрутки полузавершённых загрузок; гонок параллельных create не
  страхуется — это осознанный компромисс, §7).

### 3. Ограничение размера — вариант (c): проверка на complete + cleanup

Presigned PUT принимает объект любого размера (см. контекст). Поэтому:

1. **На `complete`** сервис измеряет объект (`StatObject`) и сравнивает
   с `sizeBytes`, заявленным на create. Расхождение (в т.ч. объект
   крупнее лимита) → `Failed` + удаление объекта + `422`. Лимит
   `MAX_UPLOAD_BYTES` таким образом действует на **заявленный** размер
   на create и на **фактический** — на complete.
2. **Фоновый cleanup** (`PendingModelCleanupService` + hosted worker,
   часовой цикл, батчи по 100): модели `Pending` старше
   `PresignedUpload:PendingExpiryHours` (дефолт 6 ч, изменено с 24 в
   замечании к 5.2) удаляются —
   сначала объект (если есть), потом строка. Устойчив к ошибкам S3
   (ошибка не роняет батч, строка переживёт до следующего цикла).
3. S3 Lifecycle-правила **не используются**: у Pending-объектов нет
   общего безопасного префикса (ключ содержит `ownerId`/`modelId`), а
   удаление «по возрасту объекта» задело бы и свежие.

**Остаточный риск** (зафиксирован как TD-34): между presigned PUT и
`complete` (до 24 ч) злоумышленник может занять произвольный объём
хранилища, не создавая валидных моделей; лимит на это не наложен —
его не наложить средствами SeaweedFS (a/b отклонены). Митигация:
квота Pending, cleanup, (в проде) мониторинг объёма бакета.

### 4. Проверка объекта на complete

- существование — `StatObject`;
- размер — `StatObject.Length == sizeBytes` (заявленный);
- GLB — первые 12 байт (magic `glTF`, version 2, totalLength ≥ 12 и ≤
  размеру объекта) читаются **presigned GET + заголовком
  `Range: bytes=0-11`** обычным `HttpClient` (Minio SDK 7.0.0
  `GetObjectAsync` с Range падает `PartialContentException` — проверено).

### 5. Публичный эндпоинт и S3-детали

- Presigned URL строится против `Minio:PublicEndpoint`
  (`PUBLIC_S3_ENDPOINT`), а не внутреннего хоста `storage:9000` —
  иначе браузер не дотянулся бы. Тесты (интеграционный с override
  `PublicEndpoint` + E2E) проверяют, что URL не содержит внутреннего
  хоста.
- CORS на S3 настроен в 3d.x и **не менялся**: origin Gateway уже в
  `S3_CORS_ORIGINS`; E2E кладёт PUT **из браузера** (`page.evaluate` +
  `fetch`), т.е. реальная CORS-проверка, а не обход через Node.
- Presigned-флоу **сам создаёт бакет** (`EnsureBucketExistsAsync` до
  подписи): на SeaweedFS auto-create бакета из presigned PUT требует
  Admin-ключ, который мы намеренно не настраиваем — без этого первый
  PUT на свежем хранилище падал 403 (видено на тестовом стенде:
  `auto-create bucket … permission denied - requires Admin permission`).
  v1-флоу бакет уже создавал в `UploadFileAsync`.
- `headers` в ответе create — информационные (SeaweedFS не сохраняет
  отправленный `Content-Type`).

### 6. TEMP до Фазы 6

`complete` финализирует модель в `Ready` **без обработки**
(`Uploaded→Processing→Ready` — машина статусов из 5.1, все переходы
через неё). Помечено комментарием `// TEMP:` в коде
(`UploadCompletionService`): с появлением processing-воркера (Фаза 6)
`complete` будет останавливаться на `Uploaded` и публиковать событие.

### 7. Конкурентность

`complete` сначала **атомарно** заявляет переход через условный
SQL-UPDATE (`WHERE status = 'Pending'`); параллельные `complete`
дают ровно один результат (проверено тестом: 8 параллельных вызовов →
один `Ready`, остальные — идемпотентные 200). Квота Pending при этом
мягкая: гоночные параллельные create могут формально превысить лимит —
осознано (квота — антиабьюз, не точный счётчик).

### 8. Конфигурация (новые переменные, в `.env.example`)

| Переменная | Свойство | Дефолт |
|---|---|---|
| `MODELS_UPLOAD_URL_EXPIRY_MINUTES` | `PresignedUpload:UrlExpiryMinutes` | 15 |
| `MODELS_PENDING_QUOTA` | `PresignedUpload:PendingQuota` | 20 |
| `MODELS_PENDING_EXPIRY_HOURS` | `PresignedUpload:PendingExpiryHours` | 6 |

Лимит размера переиспользует существующий `MAX_UPLOAD_BYTES`
(теперь: максимум **заявленного** размера на create).

### 9. Миграция 5.2 (замечание человека к 5.1)

`20261129044554_ModelsFileNameIndexNonUnique`: уникальный индекс
`IX_Models_owner_id_original_file_name` заменён обычным — дубликаты
имён файлов разрешены (ключ объекта строится из `modelId`). `Down()`
обратим. Safety-pin `MODELS_MIGRATE_TARGET` поднят до этой головы
(политика: поднимать с каждой новой миграцией, зафиксировано в ADR 0020
послесловии).

## Тесты

- `PresignedUploadTests` (интеграционные, стенд ADR 0018): happy path,
  complete без загрузки (409 + Pending), размер не совпал (422 + Failed
  + объект удалён), объект не GLB (422), идемпотентность, 8
  параллельных complete → один результат, IDOR (чужой id → 404),
  квота (429), невалидные поля (400, теория), санитизация fileName,
  cleanup (удаление просроченных Pending + объектов).
- `PresignedPublicEndpointTests`: presigned URL — публичный эндпоинт,
  никогда внутренний хост.
- E2E `frontend/e2e/presigned-upload.spec.ts` (через Gateway, реальный
  браузер): create → PUT из страницы (CORS) → complete → `Ready` в
  библиотеке (с размером = фактическому); 409 без загрузки; 422
  «крупнее заявленного»; 422 не GLB; IDOR; Gateway 403 без Origin.

## Откат

`git revert` коммитов ветки `step/5-2-presigned-upload` **плюс** `Down()`
миграции `20261129044554_ModelsFileNameIndexNonUnique` (не `git reset` —
история не переписывается). Поведение v1-эндпоинта и весь прочий API не
менялись, поэтому откат не затрагивает существующие данные.

## Последствия

- Данные загрузки больше не проходят через Gateway/Models: у сервиса
  только JSON-контро-планы (килобайты), предел 100 MiB на потоках
  прокси снят.
- Контракт API аддитивный; старый SPA (multipart) работает без
  изменений до 5.3; `schema.ts` перегенерирован.
- `size_bytes` теперь фактический для presigned-загрузок (TD-32 закрыт
  для нового потока; v1-поток — до 5.3).
- Появилось фоновое обслуживание (cleanup-воркер) — первый
  `IHostedService` в Models.
- TD-34: остаточный риск объёма хранилища между PUT и complete.
