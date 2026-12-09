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
