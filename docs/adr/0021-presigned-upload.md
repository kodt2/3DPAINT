# ADR 0021: presigned-загрузка напрямую в S3 и механизм ограничения размера (шаги 5.2–5.5)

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

### 10. Клиентский флоу в SPA (шаг 5.3)

SPA больше не использует multipart-эндпоинт. Пайплайн на файл
(`presigned-upload-client.ts` + `upload-queue.ts`):

1. `POST /api/models` (create) — через общего `api`-клиента, поэтому
   single-flight refresh по 401 работает без изменений.
2. Прямой PUT в S3 на `uploadUrl` — **XMLHttpRequest** (не fetch):
   байтовый прогресс через `xhr.upload.onprogress` и настоящий abort.
   Шлются **только** заголовки из ответа create (например
   `Content-Type`) — лишних заголовков, ломающих подпись или CORS
   preflight, нет. Таймаут PUT — 10 минут.
3. `POST /api/models/{id}/complete` — завершение.

Поведение клиента:

* Клиентские проверки (расширение, размер, пустой файл — из
  `GET /api/config`) идут до create.
* Стадии UI: «Подготовка…» → «Загрузка NN%» → «Проверка…» → «Готово» /
  ошибка. Очередь — до 2 одновременных (без изменений).
* Отмена: до create — просто выкидывается из очереди; после create —
  abort PUT + best-effort `DELETE /api/models/{id}` (строка Pending
  удаляется сразу, фоновая очистка — запасной вариант); если complete
  уже завершился, честный исход — «Готово» (модель можно удалить из
  библиотеки).
* Повторы: сетевой сбой PUT — один автоматический повтор; HTTP-ответы
  финальны. Ошибка complete 409 (объект не найден), 429 (квота), 5xx и
  `403` (ссылка истекла/недействительна) — «Повторить» вручную: повтор
  создаёт новую запись и best-effort удаляет устаревшую Pending-строку
  (дубли не плодимся). 422 (содержимое: не GLB / размер) — не
  повторяется, модель видима в библиотеке как «Ошибка обработки».
* `403` на PUT **не** порождает автоматического повторного create
  (дублирование модели при истёкшей ссылке).
* Pending-строка создаваемой модели скрывается из списка библиотеки,
  пока идёт загрузка (queue-строка — единственный виджет; список
  рефетчится после complete).
* Таймауты коротких шагов (create/complete) — 5 минут; остаточный
  случай «create пришёл после таймаута» накрывается серверным
  cleanup.

Multipart-эндпоинт `POST /api/files/upload` и `upload-client.ts`
оставались в коде, но не вызывались (золотое правило: удаление —
отдельный шаг после подтверждения; план — в отчёте по шагу 5.3).
Удалены в шаге 5.5 (раздел 11).

### 11. Удаление multipart-загрузки (шаг 5.5, 2026-11-30)

По подтверждению человека v1-multipart удалён целиком (ветка
`step/5-5-remove-multipart`). Порядок: сначала перенос E2E на
presigned-контракт (зелёный сьют при живом legacy-эндпоинте), потом
удаление кода — система рабочая на каждом коммите.

Удалено (состав — `docs/CURRENT_STATE.md` §28.1):

* `POST /api/files/upload` и `GET /api/files` (`UserFilesController`);
  `GET /api/files` не использовался ни SPA, ни тестами (аудит до
  удаления).
* `IFileStorageService.UploadFileAsync`/`GetUserFilesAsync`,
  `FileStorageService.UploadFileAsync` + `ValidateFile`/
  `ValidateGlbFile`/`GetUniqueFileNameAsync`. GLB-magic-проверка при
  загрузке больше не нужна: не-GLB ловится на `complete` (раздел 4 —
  422 + `Failed` + удаление объекта).
* `FormOptions` в Models (TD-13 закрыта: файловой буферизации нет по
  построению), `DocInclusionPredicate` (скрывал только
  `UserFiles.Upload` — TD-22 закрыта), `UploadOptions.BodySlack`,
  `MaxUploadBytes` из конфига Gateway.
* `upload-client.ts`/`upload-client.test.ts` и `buildExactSizeGlb`
  (смысл — multipart-envelope), E2E-хелперы переписаны на presigned.
* `orphan-cleanup.py` + harness — одноразовый legacy-инструмент
  4.3c.2b (orphan-строки + неосновные S3-объекты multipart-эры); сироты
  presigned-эры чистит `PendingModelCleanupService` (раздел 3).

Лимиты после 5.5:

* **Body-лимит API** — фиксированные 1 MiB в Gateway (`ApiBodyLimitMiddleware`,
  до YARP) и Models (Kestrel, `UploadOptions.ApiBodyLimitBytes`): API-запросы —
  маленький JSON, файл через API не ходит, multipart-envelope не существует.
  В Gateway лимит дублируется **pre-check на Content-Length + drain**: Kestrel
  отвечает 413 в потоке тела и обрывает соединение, что прямой клиент видит как
  413, а edge-прокси перед гейтвеем (Caddy) — как 502; кроме того, оборванное
  соединение отравляет keep-alive-пул клиента — следующий запрос на том же
  соединении падает в 502 (воспроизведено: undici, два последовательных
  oversized-POST — второй стабильно 502). Поэтому middleware сначала
  **читает и выбрасывает** тело (до дрейн-капа 8 MiB), а затем отвечает 413:
  полностью прочитанное тело оставляет соединение живым, Caddy и браузеры
  получают полный 413 на здоровом соединении. Kestrel-лимит в Gateway
  при этом равен дрейн-капу (8 MiB), а не 1 MiB: 1 MiB — уровень middleware,
  Kestrel — backstop для тел без Content-Length (chunked) и для дрейна.
* **Лимит размера файла** — `MAX_UPLOAD_BYTES` остаётся **app-level**
  проверкой `sizeBytes` на create (читаемый `400 ProblemDetails`);
  фактическое расхождение — `complete` (раздел 3, 422). `GET
  /api/config` отдаёт тот же лимит и расшитения.
* Покрытие ошибок сохранено: over-limit — 400 на create (E2E, напрямую
  в Models и через Gateway), exactly-at-limit — 201 (через Gateway),
  size-mismatch и не-GLB — 422 + `Failed` + удаление объекта (интеграции
  Models + E2E `presigned-upload.spec.ts`).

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
- Шаг 5.3: Vitest — `presigned-upload-client.test.ts` (create → PUT с
  подписанными заголовками → complete; прогресс; 429/400 create; сетевой
  сбой с автоматическим повтором; 403 как истёкшая ссылка без
  автоповтора; 5xx; 409/422/404 complete; отмена в каждой стадии с
  DELETE строки; «поздний» complete после отмены),
  `upload-queue.test.ts` (конкурентность 2, стадии, скрытие Pending-строк,
  отмена/повтор, устаревшие строки, 401), `UploadPanel.test.tsx`
  (стадии UI, локальные отклонения, отмена/повтор).
- E2E `frontend/e2e/upload.spec.ts` (переписан под SPA-флоу): загрузка
  GLB через UI → «Готово» → карточка → вьюер; два файла; перегруз и
  не-GLB отклоняются **клиентом** (create не шлится); битый GLB → 422
  без «Повторить» + карточка «Ошибка обработки»; квота Pending 429
  (стенд `MODELS_PENDING_QUOTA=3`); отмена на середине (CDP-троттлинг)
  — карточка не появляется и после перезагрузки; просроченная сессия →
  логин. `helpers.ts` (`presignedUpload`) переключён на новый флоу, так
  что все остальные спеки загружают модели через него.

## Откат

`git revert` коммитов ветки `step/5-2-presigned-upload` **плюс** `Down()`
миграции `20261129044554_ModelsFileNameIndexNonUnique` (не `git reset` —
история не переписывается). Поведение v1-эндпоинта и весь прочий API не
менялись, поэтому откат не затрагивает существующие данные.

Шаг 5.3 откатывается `git revert` коммитов ветки
`step/5-3-spa-presigned`: это только клиентский код SPA (без миграций и
без изменений API-контракта), поэтому откат не затрагивает данные и
сервер.

## Последствия

- Данные загрузки больше не проходят через Gateway/Models: у сервиса
  только JSON-контро-планы (килобайты), предел 100 MiB на потоках
  прокси снят.
- Контракт API аддитивный; `schema.ts` перегенерирован.
- С шага 5.3 SPA использует только presigned-флоу; v1-multipart-эндпоинт
  и `upload-client.ts` удалены в шаге 5.5 (раздел 11) — presigned
  единственный путь загрузки.
- `size_bytes` теперь фактический для всех загрузок (TD-32 закрыт
  полностью; legacy-источник размера `IFormFile` удалён в 5.5).
- Появилось фоновое обслуживание (cleanup-воркер) — первый
  `IHostedService` в Models.
- TD-34: остаточный риск объёма хранилища между PUT и complete.
