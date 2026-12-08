> Исторические отчёты по шагам, вынесенные из `IMPLEMENTATION_PLAN.md` (компактирование 2026-12-03).
> Архив: не обновляется. Актуальное состояние — `docs/CURRENT_STATE.md`, план и открытые задачи — `IMPLEMENTATION_PLAN.md`.

---

## Фаза 5 (полный исходный план с чек-листами)

## Фаза 5. Model Service + S3-хранилище

**Цель:** метаданные моделей — в Models, файлы — в S3-хранилище, загрузка напрямую из браузера.

> **Примечание 2026-11-22 (шаг 3.0):** presigned URL уже подписываются с публичного S3-эндпоинта (`PUBLIC_S3_ENDPOINT`, TD-3 закрыт) — Models Service будет использовать тот же паттерн (внутренний endpoint для своих операций, публичный — для подписи). Отдельного пункта «публичный endpoint» в Фазе 5 больше нет.

> **Ревизия 2026-11-28 (после Фазы 4, решение человека):** монолит (`legacy/monolith`) фактически стал Model Service (чистый JSON API, S3, owner-check, миграции, JWT по JWKS). **НЕ писать новый сервис с нуля — преобразовать монолит на месте** (ADR 0019). Фаза 5 = 5.0–5.4; 5.2–5.4 — только по явной команде человека.

**5.0. Переименование и .NET 10 — поведение не меняется (ветка `step/5-0-models-rename`)** ✅ 2026-11-29
- [x] Тег `pre-models-rename` на `main`.
- [x] `git mv legacy/monolith` → `services/models` (история сохраняется, проверка `git log --follow`). Проект и namespace `LoginAndReg` → `ThreePaint.Models` (csproj, sln, using, Dockerfile); compose: service `web` → `models`, `monolith-migrate` → `models-migrate`; том БД (`pgdata`) не переименовать (записать причину).
- [x] .NET 8 → .NET 10 (LTS): TFM, SDK/runtime-образы (теги зафиксированы), пакеты (EF Core/Npgsql, Minio SDK, Swashbuckle или встроенный OpenAPI, JwtBearer) до совместимых стабильных версий; предупреждений не больше прежнего (идеал — 0), `TreatWarningsAsErrors`. Корневой `global.json` → 10.x; `services/gateway/global.json` удалить (различий больше нет); Makefile — единый SDK-образ.
- [x] Миграции EF — как есть: чистая БД → вся цепочка; существующая dev-БД → без изменений схемы (`has-pending-model-changes` чистый).
- [x] Env: `MONOLITH_*` → `MODELS_*` (включая `MONOLITH_MIGRATE_TARGET` → `MODELS_MIGRATE_TARGET`, пин остаётся) одним коммитом: compose, `.env.example` (с заметкой о переименовании), e2e-стенды, README; Gateway `Upstream:Monolith` → `Upstream:Models` (конфиг, тесты, compose).
- [x] Docs: «монолит» → «Models Service» там, где речь о действующем сервисе (README/ARCHITECTURE/CURRENT_STATE); исторические ADR не переписывать; ADR 0019 «Models = бывший монолит».
- [x] Проверка: make test, make test-auth, make e2e, make e2e-short, make e2e-https, make check-prod, live-смоук через Gateway; размер образа и время сборки до/после (в отчёт).
- [x] Откат: тег `pre-models-rename`.

**5.1. Модель данных (ветка `step/5-1-model-data`)** — ✅ завершён 2026-11-29 (ADR 0020, CURRENT_STATE §24)
- [x] Целевая сущность по ARCHITECTURE §4.2: Id, OwnerId (string/guid, без FK), Name, Description?, Status (Pending/Uploaded/Processing/Ready/Failed), OriginalObjectKey, GlbObjectKey?, PreviewObjectKey?, OriginalFileName, ContentType, SizeBytes, VertexCount?, FaceCount?, BoundingBox? (jsonb), HasUv? (bool), FailureCode?, FailureReason?, CreatedAt, UpdatedAt. (OwnerId — text, как в 4.3a: GUID без FK, решение 2026-11-27.)
- [x] Миграция, адаптирующая существующую таблицу с сохранением данных: `20261129005535_ModelsTargetEntity` — rename таблицы/колонок, бэкилл (Status=Ready, GlbObjectKey=OriginalObjectKey, PreviewObjectKey=thumbnail если есть, name=original_file_name, content_type, updated_at), затягивание NOT NULL; `Down()` обратима (ADR 0020 §1). Safety-pin `MODELS_MIGRATE_TARGET` → 5.1 head.
- [x] Доменные переходы статусов в одном месте (`ModelStatusMachine`/метод агрегата); недопустимый переход → исключение; тесты на все допустимые и недопустимые пары (источник истины — ARCHITECTURE §5, включая Failed → Uploaded для retry). (37 тестов, полная матрица 5×5.)
- [x] DTO API: добавить `status`, `hasUv`, `failureReason?` (существующие — Ready/null); старые поля не удалять; `gen:api:check` зелёный; SPA без изменений поведения; в библиотеке статус показывать только если не Ready (минимальная правка + тест). (`model-status.ts` + 4 unit-теста, бейдж на карточке.)
- [x] Индексы: `(OwnerId, CreatedAt DESC)`, `(Status)` для фоновых задач; проверить план запроса списка. (+ unique `(owner_id, original_file_name)`, как было.)
- [x] Стиль имён таблицы/столбцов — как сейчас (записать выбор в ADR/отчёт). (ADR 0020: таблица `"Models"` PascalCase, столбцы snake_case — текущий стиль.)
- [x] Проверка: make test (статус-машина, миграция на непустой БД), make e2e, make check-prod, live-смоук. (Models 53/53, Gateway 72/72, e2e 34/34, e2e-short 1/1, e2e-https 36/36, check-prod PASS, live-смоук 200/201.)

**5.2. Presigned-загрузка (по явной команде)** — ✅ 2026-11-29, `step/5-2-presigned-upload`, ADR 0021
- [x] `POST /api/models` → запись `Pending` + presigned PUT на публичный S3-endpoint (короткий срок); ключ `{ownerId}/{modelId}/original/{sanitizedFileName}` (санитизация имени). (+ валидация, квота Pending 429; live-проверено: SeaweedFS не ограничивает размер presigned PUT → механизм (c): проверка на complete + cleanup, TD-34).
- [x] `POST /api/models/{id}/complete` → HEAD объекта (существует; размер ≤ лимита и равен заявленному; Content-Length) + чтение первых 12 байт (GLB-проверка) через Range-запрос → `Uploaded`; закрывает TD-32. (TEMP до Фазы 6: финализация в `Ready` без обработки; идемпотентность, IDOR-404, атомарный claim; объект при нарушении — удалён, 422; объекта нет — 409, остаётся Pending).
- [x] Фоновая задача удаления `Pending` старше 24 ч (запись + объект); lifecycle-правило S3, если SeaweedFS поддерживает (иначе только задача). (Только задача — у Pending-объектов нет общего безопасного префикса для lifecycle, ADR 0021 §3; часовой цикл, батчи 100, устойчиво к ошибкам S3.)
- [x] Старый multipart остаётся до 5.3. (Не тронут; SPA ещё на multipart до 5.3.)
- [x] Отчёты/доки: ADR 0021, CURRENT_STATE §25, README, `.env.example` (`MODELS_UPLOAD_URL_EXPIRY_MINUTES`, `MODELS_PENDING_QUOTA`, `MODELS_PENDING_EXPIRY_HOURS`), TECH_DEBT (TD-32 закрыт для presigned-потока, TD-34 добавлен), `schema.ts` перегенерирован; E2E `presigned-upload.spec.ts` (6 тестов, PUT из браузера = реальная CORS).
- [x] Валидация (2026-11-29): `make test` — Models 78/78 + Gateway 72/72; `make test-auth` — 32/32; `make e2e` — 40/40; `make e2e-short` — 1/1; `make e2e-https` — 42/42; `make check-prod` — PASS; frontend `gen:api:check`/lint/131 unit-тестов/сборка — OK.

**5.3. SPA: presigned-загрузка (по явной команде)** — ✅ 2026-11-29, `step/5-3-spa-presigned`, ADR 0021 §10
- [x] Загрузка через presigned (XHR PUT с прогрессом, abort, повтор). (create → XHR PUT в S3 → complete; стадии «Подготовка…/Загрузка NN%/Проверка…/Готово»/«Отменено»; отмена после create — best-effort DELETE строки; 403/409/429/5xx — «Повторить», 422 — без него; Pending-строка скрыта из библиотеки до complete; E2E 8 тестов + 25+ unit-тестов.)
- [x] Старый multipart — удалить только после подтверждения человека; e2e. (SPA на presigned; multipart-эндпоинт и `upload-client.ts` остались в коде, не вызываются; план удаления — в отчёте 5.3, удаление — отдельный шаг по команде.)
- [x] Отчёты/доки: ADR 0021 §10 (клиентский флоу), CURRENT_STATE §26, README, TECH_DEBT (TD-32 переформулирован, TD-34 — предусловие прод-деплоя, TD-35 — Content-Type), E2E-стенды `MODELS_PENDING_QUOTA=3`.
- [x] Замечания к 5.2 (приняты человеком): дефолт `MODELS_PENDING_EXPIRY_HOURS` 24 → 6 (везде); TD-34 — предусловие первого прод-деплоя; TD-35 добавлен.
- [x] Валидация (2026-11-29): `make test` — Models 78/78 + Gateway 72/72; `make test-auth` — 32/32; `make e2e` — 41/41; `make e2e-short` — 1/1; `make e2e-https` — 43/43; `make check-prod` — PASS; frontend `gen:api:check`/lint/156 unit-тестов/сборка — OK.

**5.4. Gateway: JWT-проверка по JWKS (TD-31, по явной команде)** — ✅ 2026-11-29, `step/5-4-gateway-jwt`, ADR 0011 §7, ADR 0018 §18
- [x] Кэш ключей, повторные запросы при неизвестном kid с ограничением частоты (30 с), публичные маршруты без токена (явный allowlist, default-protected), 401 ProblemDetails (форма сервисного 401 + `WWW-Authenticate: Bearer`), тесты (`JwtAuthTests` — 34; полный Gateway 107/107).
- [x] Cookie `jwt` (приоритет) **или** `Authorization: Bearer` (явный Bearer-fallback + prefetch JWKS до валидации); RS256, `kid`, iss/aud/exp, `ClockSkew` — те же параметры, что у Models; сервисы продолжают валидировать сами (defense in depth).
- [x] JWKS-сбой → 401 (не 500), сервис стартует без Auth; клиентские `X-User-*`/`X-Forwarded-User` удаляются на всех `/api/**`; порядок correlation → rate limit → origin → authn (проверено тестом).
- [x] `/.well-known/jwks.json` на Gateway **не** добавлен (решение 5.4).
- [x] Отчёты/доки: ADR 0011 §7, ADR 0018 §18, CURRENT_STATE §27, README (JWT-валидация + `GATEWAY_JWKS_*`), TECH_DEBT (TD-31 закрыт; TD-36 — latent Bearer-баг Models; TD-37 — мёртвый `Upstream:Monolith` в appsettings Gateway), `.env.example`.
- [x] Валидация (2026-11-29): см. отчёт 5.4 (`make test` — Models 78/78 + Gateway 107/107; e2e/e2e-short/e2e-https/check-prod — OK).

**5.5. Удаление multipart-загрузки (по явной команде)** — ✅ 2026-11-30, `step/5-5-remove-multipart`, ADR 0021 §11
- [x] Сначала E2E (коммит 1): upload-limit-спеки — на presigned. over-limit: `create` с `sizeBytes = maxUploadBytes + 1` → `400 ProblemDetails` («превышает лимит») напрямую в Models (`E2E_MODELS_URL`); exactly-at-limit: `create` с `sizeBytes = maxUploadBytes` через Gateway → `201` (`id` + `uploadUrl`). `trackUploadRequests()` удалён, хелперы `uploadModel()`/`uploadViaUi()` — presigned-флоу (create → PUT uploadUrl → complete). Сьют зелёный при живом legacy-эндпоинте.
- [x] Удаление Models: `UserFilesController` (`GET /api/files` + `POST /api/files/upload` — ссылок из SPA/тестов нет, аудит до удаления), `UploadFileAsync`/`GetUserFilesAsync` + `ValidateFile`/`ValidateGlbFile`/`GetUniqueFileNameAsync`, `FormOptions` (TD-13 закрыта), `DocInclusionPredicate` (TD-22 закрыта), `UploadOptions.BodySlack`.
- [x] Лимиты: body-лимит API — фиксированные 1 МБ в Gateway (`ApiBodyLimitMiddleware` — pre-check по Content-Length **до YARP**, чистый 413 problem+json; Kestrel `MaxRequestBodySize` — backstop для chunked) и Models (`UploadOptions.ApiBodyLimitBytes` + Kestrel-backstop); `MAX_UPLOAD_BYTES` — app-level проверка `sizeBytes` на create (читаемый 400) и фактического размера на complete (422); `MaxUploadBytes` выведен из конфига Gateway (env, `appsettings.json`, compose). Без pre-check 413 через Caddy падал в 502 (Kestrel отвечает в потоке тела и обрывает соединение) — исправлено, проверено на https-стенде.
- [x] Frontend: удалены `upload-client.ts`/`upload-client.test.ts` и `buildExactSizeGlb`; `schema.ts` перегенерирован (−33 строки: `/api/files*`); lint/test/build зелёные.
- [x] Удалён `services/models/tools/orphan-cleanup.py` + harness (`test-orphan-cleanup.sh`, `test-stand-override.yml`) — одноразовый legacy-инструмент 4.3c.2b; сироты presigned-эры чистит `PendingModelCleanupService`.
- [x] Тесты: `ApiHelpers.PresignedUploadAsync` (create → PUT → complete) — `OwnerResolutionTests` мигрирован (IDOR-покрытие сохранено); Gateway: роутинг/JWT-тесты на `/api/models` (удалены InlineData `/api/files*`).
- [x] Отчёты/доки: ADR 0021 §11, CURRENT_STATE §28 + чек-лист §10, README (загрузка + таблица env), ARCHITECTURE (текущее состояние), TECH_DEBT (закрыты TD-13/TD-22/TD-28/TD-32).
- [x] Gateway: `ApiBodyLimitTests` (3): body > 1 MiB на `/api/**` → 413 и не доходит до upstream; ровно 1 MiB → проходит; публичный `/api/auth/login` без токена — 413.
- [x] Валидация (финальная, 2026-11-30): `make test` — Models 78/78 + Gateway 108/108; `make test-auth` — 32/32; `make e2e` — 43 passed / 2 skipped (+2 новых 413); `make e2e-short` — 1/1; `make e2e-https` — 45/45 (413 проходит и через Caddy); `make check-prod` — PASS; frontend lint/146 unit-тестов/сборка — OK; `gen:api:check` — OK; live Swagger Models — без `/api/files*`.

**Готово, когда:** новые модели загружаются через presigned (PUT + complete), список/просмотр/удаление работают, Gateway проверяет JWT (5.4), монолита в репозитории нет, multipart удалён (5.5). — **все пункты выполнены** (монолит удалён в 4.3c.2b).

---
