# Фаза 6: асинхронный конвейер обработки

История решений и грабель Фазы 6 (RabbitMQ, контракты событий, Outbox, Processing worker, SPA). Пошаговые чек-листы — `IMPLEMENTATION_PLAN.md`, архитектурные решения — `ARCHITECTURE.md` §7.1 и ADR 0004/0023, состояние кода — `docs/CURRENT_STATE.md`.

## Шаг 6.0 — брокер, контракты, готовность (2026-12-09, слит в `main` как `aead322`)

Цель — инфраструктура без изменения поведения. Что появилось:

* **Контракты.** `contracts/events/*.schema.json` (JSON Schema draft 2020-12, `additionalProperties: false`, общие поля `eventId`/`correlationId`/`occurredAt`/`schemaVersion`) + валидные примеры; C#-записи в `contracts/dotnet` (`ThreePaint.Contracts.Events`).
* **Брокер.** `rabbitmq:3.13-management`, vhost `3dpaint`, topic-обменники по типу события, очереди инбоксов и DLQ, политика `dlq-retention` (7 дней). AMQP наружу не публикуется, management UI — только dev-override и только loopback. Definitions рендерятся one-shot сервисом `rabbitmq-defs` из шаблона значениями из `infra/.env`.
* **Права.** `admin` (UI/ops), `models`/`processing` — без тегов, только свои очереди/обменники; на management API сервисные пользователи получают 401.
* **Готовность.** `/health/ready` Gateway = апстримы отвечают И JWKS Auth получен хотя бы раз (латируется).

Грабли, которые стоили времени:

1. **`chmod 600` на отрендеренных definitions.** Брокер читает файл от другого пользователя → «management.load_definitions … cannot be read by the node». Лечение: `chmod 644` (файл не секрет — пароли подставляются в него из env при рендере, но сам файл лежит в одноразовом volume).
2. **Порты в тестовых стендах.** `15672` занят dev-стеком → e2e-стенду нужен собственный (`RABBITMQ_MGMT_PORT`, в Makefile `E2E_RABBITMQ_MGMT_PORT ?= 15673`).
3. **Права на очередь.** MT пишет в `models.inbox` (не в обменник) и объявляет её с `x-dead-letter-*`; при расхождении аргументов брокер отвечает 406, при недостаточных правах — 403. Права и аргументы очереди — часть контракта (ADR 0023).

## Шаг 6.1 — Outbox, консьюмеры, воркер, SPA (2026-12-09, ветка `step/6.1-outbox-consumers`)

Первый шаг, меняющий поведение: загрузка стала асинхронной.

**Поток.** `POST /api/models` → presigned PUT в S3 → `POST /api/models/{id}/complete` (проверка объекта) → в **одной транзакции** статус `Uploaded→Processing` + событие `ModelUploaded` в EF Outbox → диспетчер публикует в `ModelUploaded` → `processing.inbox` → воркер скачивает файл, рендерит результат, пишет в S3 → `ModelProcessed` (или `ModelProcessingFailed`) → `models.inbox` → консьюмеры применяют изменения идемпотентно (`ProcessedEvents.event_id`) → SPA видит `Ready`/`Failed` опросом.

**Лицензия.** MassTransit **9.x — коммерческий** (`licenseUrl = https://massient.com/license` с 9.0.0 по метаданным nuget). 8.x — Apache-2.0, поэтому запинены на **8.5.12** (опубликован 2026-10-21, есть target `net10.0`). Срок поддержки 8.x официально подтвердить не удалось (страница лицензий недоступна из рабочей среды); наблюдаемо линию сопровождают параллельно с 9.x. Риск и план выхода — TD-45.

**Грабли 6.1** (все найдены живой проверкой на стенде, не тестами):

1. **Конверт MT vs aio-pika.** Без `UseRawJsonSerializer` MT оборачивает сообщение в свой конверт (`messageId`/`message`/`headers`) — Python не может его разобрать. Включили raw; но и **`.UseRawJsonDeserializer()`** обязателен — иначе MT на приёме ждёт конверт и не видит сообщения.
2. **Newtonsoft в raw-сериализаторе.** Он игнорирует `[JsonPropertyName]` (System.Text.Json) → поля приходят `null`. Решение: в контрактных record'ах два атрибута — `JsonPropertyName` + `JsonProperty`.
3. **`MT-MessageType`.** По «сырому» телу MT определяет тип сообщения только по этому заголовку. Python-издатель обязан его ставить; значение — CLR-имя типа. Источник истины — `contracts/events/message-types.json`, сверяется и в C#-тестах (reflection), и в pytest. Альтернатива «отдельная очередь на тип» отвергнута (новая топология, больше прав/DLQ-сущностей).
4. **`S3_ENDPOINT`.** Воркер ходил на `storage:8333`, а S3 API у SeaweedFS в этом стеке — на **9000**; каждый файл падал `EndpointConnectionError` → `processing_error`.
5. **aio-pika `message.process()` + ручной ack.** Даёт `MessageProcessError("Message already processed")` и переотдачу → двойная обработка. Обработчик подтверждает вручную: успех → `ack`; `InvalidEventError` → `nack(requeue=False)`; прочие ошибки → уже опубликован `*Failed`, затем `nack(requeue=False)`.
6. **Смена статуса при сбое постановки в очередь.** `Uploaded→Failed` отсутствовал в машине статусов — модель навсегда застревала в `Uploaded` (никакой эндпоинт её не двигал). Добавили переход.
7. **Свип `processing_timeout` и точность времени.** Условный UPDATE по `updated_at = <прочитанное значение>` нестабилен (округление microseconds); условие переписали на «дедлайн» (`updated_at < cutoff`), а конкурентность держит `status = 'Processing'`.
8. **Фоновые задачи в интеграционных тестах.** Hosted-сервисы (свипы) стартуют вместе с тестовым хостом и могут изменить строку под ассертом → тесты снимают `PendingModelCleanupWorker`/`StaleProcessingCleanupWorker` из DI и вызывают свип явно.

**Тесты, которые теперь постоянные** (`make test`):

* Outbox: событие и смена статуса коммитятся вместе и доставляются ровно один раз; при «упавшем» диспетчере событие лежит в `OutboxMessage` и доставляется после его запуска; сбой публикации откатывает и статус, и событие.
* Консьюмеры: повтор `eventId` — no-op; сбой между маркером и обновлением модели откатывает оба (`varchar(500)`-переполнение как детерминированная ошибка); удалённая модель — consume + удаление артефактов.
* Retry: два параллельных запроса → ровно одна публикация (200 + 409), неретраибельный код → 409 с `failureCode`.
* Свип: старая `Processing` → `Failed(processing_timeout)` → `/retry` 200; свежая — не тронута.
* Конформанс: схемы ↔ C#-record'ы (имена, required, типы, примеры) и схемы ↔ pydantic; `MT-MessageType` с обеих сторон.

**SPA.** `useModelPolling` (опрос только пока есть `Uploaded/Processing`, стоп в терминальных статусах и на unmount, пауза при скрытой вкладке); стадия «Обработка» в пайплайне панели загрузки (ошибка помечает стадию, «Готово» не показывается раньше времени); карточка — бейдж с пульсацией (без анимации при `prefers-reduced-motion`), реальное превью `thumbnailUrl` c `loading="lazy"` и fallback на SVG-заглушку, причина ошибки и кнопка «Повторить» (ретраибельность решает сервер: 409 + `failureCode`).

**E2E** (`processing.spec.ts`): upload → `Обработка` → `Готово` с реальным превью; остановленный воркер (docker stop) — модель остаётся `Processing` → после старта обрабатывается; битый GLB — `Failed` с причиной и объясняющий 409 на «Повторить»; удаление во время обработки — карточка не возвращается.

**Что осталось за рамками 6.1:** реальный рендер и замеры (6.2), удаление TEMP-режима `MODELS_FINALIZE_WITHOUT_PROCESSOR` (6.3), UI-пределы обработки из конфигурации (TD-46), `failureCode` в `ModelDto` (TD-47).

## Шаг 6.2 — реальный процессор (2026-12-09, ветка `step/6.2-processing-real`)

Заменили фейковый процессор реальным: разбор GLB, статистика (`vertexCount`,
`faceCount`, `boundingBox`, `hasUv`) и превью WebP 512×512. Контракт события не
изменён (добавлено только опциональное `hasUv`).

**Пререквизиты** (3 отдельных коммита): `ip_range` для app-network (фиксированный
IP Caddy больше не пересекается с динамическими — `make e2e-https` 3× подряд
зелёный) + `docker pause/unpause` вместо stop/start (иначе браузеры ловят
`ERR_NETWORK_CHANGED`); TD-47 (`failureCode` в `ModelDto`, SPA скрывает
«Повторить» для неретраибельных кодов); TD-46 (таймаут обработки из `/api/config`).

**Выбор по измерению** (ADR 0024): собственный stdlib-парсер GLB вместо
`pygltflib`/`trimesh` (7.3 мс / 10.8 MiB против 26/21 и 14/26 на 500k-сфере; у
pygltflib нет Draco, у trimesh нет Meshopt), рендер — headless Chromium +
three.js 0.187 (SwiftShader) вместо pyrender+OSMesa (EGL в контейнере не
инициализируется, OSMesa съедает больше памяти на больших текстурах и не умеет
Meshopt) и Blender (другой шейдинг, больше образ).

**Грабли 6.2** (все найдены живыми прогонами):

1. **SeaweedFS слушает только один интерфейс.** С `processing-net` контейнер
   хранилища получил второй IP, но S3 остался привязан к первому — воркер
   получал `Connection refused`. Лечение: `-ip=0.0.0.0` в команде `weed server`.
2. **`minimalGlb()` в e2e перестал быть валидным.** Парсер требует геометрию, а
   фикстура была «шапка + пустой asset» → `corrupt` («нет геометрии»). Фикстура
   заменена на настоящий куб.
3. **Пиксельная проверка превью в браузере.** `getImageData` падал с
   `SecurityError` (CORS taint), а после перехода на blob-URL картинка рисовалась
   пустой (`onload` срабатывает до декодирования WebP). В e2e оставлена проверка
   контейнера/размера WebP, а сами пиксели проверяются в pytest (Pillow) — там
   никаких браузерных квирков.
4. **Креш Chromium на старте под нагрузкой** (exit -5) и долгая инициализация
   страницы: добавлен один автоматический повтор рендера и «щедрый» бюджет
   старта/инициализации, пропорциональный таймауту задачи.
5. **Лимиты структуры.** Запрет «больше одного буфера» отбрасывал валидные файлы
   (Meshopt-фикстуры) — проверка заменена на «нет `uri` в буферах/изображениях».
6. **Один последовательный воркер против всего e2e-прогона.** Стенд получил
   8 CPU, 240 с на задачу, `workers: 3` и ожидание терминального статуса до 4
   минут; остаточная связанность — TD-48.
7. **Коды `unsupported_extension`/`corrupt` ломают «вьюерные» ожидания.** Тесты
   `viewer.spec.ts` и `compressed-glb.spec.ts`, где ошибка ожидалась во вьюере,
   переведены на проверку `Failed`-карточки с причиной (реальный пайплайн
   отбраковывает файл раньше).

**Проверки:** pytest 34 (все синтетические модели + kill по таймауту и памяти +
«внешний URI не делает запросов» + идемпотентность), Models 100, Gateway 115,
frontend 178, e2e 106/3 skipped, e2e-https 108/1 skipped, нагрузка 21 подряд и 8
параллельно — все `Ready`, `make verify-full` PASS.

## Шаг 6.3 — финализация Фазы 6 (2026-12-09, ветка `step/6.3-finalize-processing`)

Финальный шаг фазы: убрать временное, закрыть дублирование ассетов, добавить
наблюдаемость и операционные процедуры.

1. **Ассеты рендера больше не в git.** ~2.6 МБ three.js/Draco/Meshopt, которые в
   6.2 были закоммичены, теперь приносит build-stage образа (`npm ci` по
   `frontend/package-lock.json` → `/app/three-assets`), а для локальных прогонов —
   `services/processing/scripts/sync-three-assets.mjs`. Рассинхрон версий ловят
   `scripts/check-three-version.mjs` (`make verify`) и pytest. Сеть нужна только
   при сборке образа (runtime ничего не скачивает).
2. **Временное удалено:** `MODELS_FINALIZE_WITHOUT_PROCESSOR`, `ISynchronousFinalizer`/
   `SynchronousFinalizer`, `NotConfiguredModelEventPublisher` и серверный
   SVG-превью. Единственный путь — асинхронный. Стенд Models-тестов получил
   собственный брокер и **тестовый процессор** (`tests/TestProcessor.cs`),
   который применяет эффекты воркера; `ModelMessagingTests` снимает регистрации
   MassTransit и ставит свой in-memory bus.
3. **Коды и повтор:** `contracts/events/failure-codes.json` согласован с
   `ModelRetryService.NonRetryableCodes` (C#-тест), vitest и pytest; постоянные
   причины (`not_glb`, `corrupt`, `limits_exceeded`, `unsupported_*`) — кнопки
   «Повторить» нет, сервер отвечает 409; временные (`timeout`, `render_failed`,
   `internal`, `processing_error`, `renderer_unavailable`, `enqueue_failed`,
   `processing_timeout`) — кнопка есть.
4. **Наблюдаемость:** `/health/ready` Processing (`broker`, `s3`, версия three,
   наличие ассетов, счётчики), периодическая строка `event=processing_metrics`,
   `modelId`+`correlationId` в логах задач, `make queues` (глубина inbox+DLQ,
   dev-only), `make audit-storage` (отчёт «в S3 без строки» / «строка без
   объекта», ничего не удаляет), клапан `PROCESSING_MAX_TASKS` для перезапуска
   воркера после N задач.
5. **RUNBOOK.md** и **`make acceptance`** (одноразовый стенд, свежие тома:
   регистрация → загрузка (обычный/Draco/Meshopt) → Ready → непустое превью →
   вьюер → битый файл без «Повторить» → удаление → отсутствие сирот → пауза
   Processing и восстановление; компактный PASS/FAIL).

**Блокер прогона:** `make test-models`/`make test` не выполняются в текущем
окружении — `api.nuget.org` недоступен (NU1301), локальный кэш NuGet неполный
(в старом томе нет MassTransit 8.5.12). Python-часть и сборка образа processing
проверены; .NET-изменения 6.3 ожидают прогона (TD-51). Дополнительно в 6.3
сделан общий кэш NuGet (`models-test-nuget-cache`, external volume) и
`--network none`-совместимая сборка, чтобы стенды не зависели от доступности
nuget.org, когда кэш полон.


## Шаг 6.3 — доведение до зелёного (2026-12-12)

Код 6.3 был написан, пока `api.nuget.org` был недоступен, поэтому это был первый
настоящий прогон .NET-части. Найдено и исправлено:

1. **NuGetAudit как ошибка** (NU1903/NU1902) на транзитивных пакетах:
   `Microsoft.Bcl.Cryptography` 10.0.2 (high) и
   `Microsoft.AspNetCore.Identity.EntityFrameworkCore` 10.0.0 (moderate).
   Оба запинены на 10.0.16 с комментарием, почему транзитивная зависимость
   пинится напрямую; Auth выровнен на ту же патч-линию (Npgsql остаётся 10.0.4 —
   11.x требует net11, что подтвердилось ошибками NU1202/NU1603).
2. **`PresignedUploadTests`** ожидал `Ready` в теле ответа `complete()`; на самом
   деле `complete()` только ставит в очередь (`Uploaded → Processing` +
   `ModelUploaded`), а `Ready` появляется после консьюмера. Тест проверяет
   `Processing` в ответе и `Ready` через detail.
3. **`ParallelComplete_ProducesSingleReadyModel`** гонял собственный harness:
   пять параллельных `complete()` дренили очередь по разу, и последняя
   публикация могла попасть в очередь уже после всех дренов. Добавлен
   `TestProcessor.DrainUntilAsync` (дренить до ожидаемого статуса или дедлайна);
   проверяемый инвариант не изменился.

Добавлена явная команда **`make warm-nuget`** (заполняет общий том
`models-test-nuget-cache` для всех .NET-проектов; никогда не побочный эффект
прогона — иначе недоступность сети маскировалась бы).

**Приёмка (`make acceptance`)** вскрыла четыре бага harness (продукт был в порядке):
`S3_CORS_ORIGINS` не содержал origin стенда (браузер не читал GLB/превью из S3 →
вьюер не рисовал, `Failed to fetch` в processing-спеке); `e2e/helpers.ts`
хардкодил проект `3dpaint-e2e`; `audit_storage.py` читал только `infra/.env` и
считал `Failed`-строку без объекта аномалией, хотя `complete()` удаляет объект
отклонённой загрузки намеренно. Destructive-сценарии (битый GLB, удаление во
время обработки) теперь идут **после** аудита — они намеренно оставляют следы,
которые `make audit-storage` и должен показывать.

**Итог:** `make test-models` 100/100, `make test` (Models 100 + Gateway 115),
`make test-auth` 32/32, `make acceptance` **7/7**, нагрузка 60/60 + 7/7 (3 удалены
во время обработки, сирот 0), `make verify-full` **PASS** (e2e 106, e2e-https 108,
check-prod). TD-51 закрыт.


## Шаг 6.5a — Paint, срез 1 (2026-12-12, `step/6.5a-paint-slice1`)

Версии текстур и пересборка GLB с покраской (ADR 0010 §10/§11).

- **Models:** `ModelTexture` + миграция, API версий (create/complete/download/list)
  с проверками `hasUv`, `Ready`, `baseVersion` (409 + `currentVersion`), лимитов
  (2048, 16 МБ), PNG-подписи и IHDR, квот и IDOR; `complete()` одной транзакцией
  делает версию текущей, предыдущую — `Superseded`, пишет `TextureUpdated` в
  Outbox и переводит модель в `Processing`; ретенция и свип Pending;
  `IUserLimits` как точка расширения тарифов.
- **Контракт:** `texture-updated.schema.json`, C# record, pydantic, тесты
  конформанса; обменник/биндинг/права брокера.
- **Processing:** консьюмер `TextureUpdated` — подмена baseColor (retarget
  существующего image, материал и sampler сохраняются), пересборка GLB на stdlib,
  превью тем же sandbox, `ModelProcessed`.
- **Frontend:** чистый движок кисти (UV→тексел, интерполяция, dirty-rect,
  undo/redo снимками с бюджетом, ластик), canvas-текстура поверх baseColor,
  панель кисти с историей версий и индикатором несохранённого, кнопка «Рисовать»
  только для `Ready`+`hasUv`, горячие клавиши, `beforeunload`.
- **Первый настоящий прогон вскрыл:** событие `TextureUpdated` публиковалось с
  `sizeBytes = 0` (сырой UPDATE обходил change tracker) — воркер отвергал его в
  DLQ, модель зависала в `Processing`; тестовая фабрика GLB писала нулевые
  вершины (`Uint8Array.set` с `Float32Array` пишет значения, не байты) — теперь
  есть regression-тест; индексы куба указывали на bufferView текстуры.
- **Открыто (TD-53):** штрихи не попадают в сохраняемый PNG (холст белый), e2e
  проверки превью помечен `test.fixme`; всё остальное (версии, конфликт, «без UV»)
  зелёное.
