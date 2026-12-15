# ADR 0023: RabbitMQ — vhost, топология событий, права, retry/DLQ (Фаза 6)

- **Статус:** принято (2026-12-09)
- **Связанные решения:** ADR 0004 (RabbitMQ + MassTransit, raw JSON для Python), ADR 0005 (Models владеет статусом), ARCHITECTURE.md §7.1 (контракты событий)

## Контекст

Фаза 6 переводит финализацию загрузки с синхронного «TEMP» в асинхронную
обработку: после `complete` модель уходит в Processing, результат
возвращается событиями. ADR 0004 уже фиксирует RabbitMQ + MassTransit
(.NET) + `aio-pika` (Python, plain JSON) и JSON Schema как источник истины.
Детали, без которых нельзя объявить права и поднять брокер (vhost, имена
обменников/очередей, DLQ, retry-политика, права, готовность), фиксируются
здесь — до кода потребителей, чтобы сервисы не «изобретали» имена.

## Решение

### Топология (broker-side контракт)
- **vhost:** `3dpaint` (единственный; default vhost не используется).
- **Обменники** (topic, durable, по одному на тип события): `ModelUploaded`,
  `ModelProcessed`, `ModelProcessingFailed`, `TextureUpdated` (6.5c-1),
  `AtlasRequested`, `AtlasReady`, `AtlasFailed` (6.5d-4a, ADR 0027); позже
  `AiJobRequested`, `AiJobCompleted`, `AiJobFailed` — добавляются тем же
  способом. Имя обменника = имя события = routing key.
- **Очереди и bindings для атласа (6.5d-4a):** `AtlasRequested` →
  `processing.inbox` (читает воркер), `AtlasReady`/`AtlasFailed` →
  `models.inbox` (читает Models). Права `models`/`processing` расширены
  регэкспом `^Atlas(Requested|Ready|Failed)$`; набор правил — только добавление,
  обратная совместимость сохраняется.
- **Важно при изменении:** definitions импортируются брокером при старте, поэтому
  после правки `infra/rabbitmq/definitions.template.json` уже поднятый брокер
  нужно **перезапустить** (`docker compose restart rabbitmq`), иначе новые права
  не применятся и сервис получит `403 ACCESS_REFUSED` на declare нового
  обменника (поймано на dev-стенде в 6.5d-4a).
- **Очереди** (durable, classic): `processing.inbox` (bind: `ModelUploaded`),
  `models.inbox` (binds: `ModelProcessed`, `ModelProcessingFailed`). Имя
  очереди сервиса — `<service>.inbox`.
- **DLQ:** `processing.inbox.dlq`, `models.inbox.dlq`; inbox-очереди несут
  `x-dead-letter-exchange = 3dpaint.dlx` и
  `x-dead-letter-routing-key = <queue>`; `3dpaint.dlx` (topic, durable)
  привязывает DLQ по их routing key. Политика `dlq-retention`:
  `message-ttl = 7 суток` на `.*\.dlq$`.
- **Сообщения:** raw JSON (без MassTransit-конверта) — Python-очереди
  читаются `aio-pika` как есть (ADR 0004). Источник истины —
  `contracts/events/*.schema.json`; .NET-модели — `contracts/dotnet`
  (`ThreePaint.Contracts.Events`), Python-модели (pydantic) — 6.1.
  Схемы строги для producer'ов (`additionalProperties: false`), потребители
  игнорируют неизвестные поля (ARCHITECTURE §7.1).
- **Имена — часть контракта:** 6.1 настраивает MassTransit явными именами
  (entity name formatter / endpoint names) так, чтобы его declare был
  идемпотентен к уже объявленной топологии. Расширение definitions — только
  добавление (обратно совместимо).

### Retry и DLQ
- Мгновенные in-process повторы: 3 попытки (MassTransit `UseMessageRetry`),
  затем сообщение отклоняется без requeue → DLQ своего сервиса.
- Delayed redelivery **не используется**: плагин
  `rabbitmq_delayed_message_exchange` в 6.0 не включается (лишняя
  зависимость образа). Нужен отложенный повтор — отдельное решение.
- Невалидное сообщение (не парсится / не соответствует схеме) в Processing
  уходит в DLQ сразу, без бесконечных повторов; идемпотентность —
  по `eventId` или `(modelId, статус)`.

### Права (наименьшие права)
- `admin` — единственный пользователь с тегом `administrator` (management UI
  и ops), пароль из env. Management UI доступен только dev-профилю и только
  на loopback.
- `models`: configure/write/read только на свои сущности — `models.inbox*`,
  `3dpaint.dlx` и event-обменники; `read` — только своя очередь.
- `processing`: то же для `processing.inbox*`.
- `guest` выключен (`loopback_users.guest = false`).
- Пароли сервисов **не в репозитории**: definitions рендерятся one-shot
  сервисом `rabbitmq-defs` из `definitions.template.json` значениями из
  `infra/.env` (образец — `infra/env/.env.example`).
- Порты: в prod-профиле брокер не публикует порты (AMQP 5672 включительно);
  в dev публикуется только management UI на loopback. `make check-prod`
  проверяет это правилом `rabbitmq publishes no ports in the production
  profile`.

### Готовность Gateway (`/health/ready`)
- Готов, когда: (1) апстримы отвечают (Models `/api/health` = 200) И
  (2) JWKS Auth был получен хотя бы раз. JWKS-проверка **латируется**:
  недоступность Auth после первого успеха не переводит ready в 503 —
  Gateway валидирует по уже загруженным ключам (`JwksKeyProvider` остаётся
  единственным путём валидации, TD-39 не затронут). `/health/live` не
  зависит ни от чего.
- Стенды (`make e2e`, `make e2e-https`, `make screenshots`, `make verify*`)
  ждут именно `/health/ready`, без фиксированных пауз.

### Outbox (требование к 6.1)
- Models публикует `ModelUploaded` **транзакционно** вместе с переходом
  `Pending → Uploaded` через EF Outbox MassTransit (`OutboxMessage` /
  `InboxState` в БД Models). Публикация «после ответа HTTP» запрещена:
  падение между commit и publish теряет событие.

## Последствия

- Плюс: права и топология объявлены до кода — 6.1 не может изобрести имена;
  DLQ/TTL и отсутствие публичных портов проверяются автоматически.
- Минус: definitions нужно поддерживать синхронно с новыми событиями
  (по строке на обменник, очередь и binding).
- **Проверено живьём (2026-12-09):** импорт definitions (4 очереди, 5
  bindings, политика `dlq-retention`), vhost `3dpaint`, пользователи
  `admin`/`administrator` + `models`/`processing` без тегов, DLX-привязки
  обеих inbox-очередей; сервисный пользователь не имеет management-доступа
  (management API отвечает 401).

## Поправка 6.1 (2026-12-09)

Уточнения, полученные при реализации шага 6.1 (ветка
`step/6.1-outbox-consumers`):

1. **MassTransit 8.5.12 (Apache-2.0), не 9.x.** У MassTransit 9.x лицензия
   коммерческая (`massient.com/license`); 8.5.12 — последняя линия Apache-2.0 и
   уже имеет `net10.0`-таргет с EF Core 10 (проверено сборкой без
   предупреждений). Версия зафиксирована в
   `services/models/ThreePaint.Models.csproj`.
2. **Строгие схемы — только пока Models и Processing релизятся вместе.**
   `additionalProperties: false` ловит опечатки producer'а, но делает
   независимые релизы ломающими. Как только сервисы начнут релизиться
   по отдельности, схему для потребителя нужно ослабить (потребитель
   игнорирует неизвестные поля — pydantic уже так настроен) и версионировать
   несовместимые изменения через `schemaVersion`.
3. **Идемпотентность потребителей — своя таблица `ProcessedEvents`.** PK =
   `eventId`; `INSERT ... ON CONFLICT DO NOTHING` и обновление модели
   выполняются в ОДНОЙ транзакции: дубликат доставки — no-op, а сбой между
   маркером и обновлением не теряет событие и не применяет его дважды.
   Inbox MassTransit на потребителях НЕ включается: один механизм, не два.
4. **Событие для удалённой модели не зацикливается:** оно consume'ится (маркер
   пишется), объекты результата (glb/preview) удаляются из S3.
5. **DLQ у .NET-потребителя — очередь ошибок MassTransit** `models.inbox_error`
   (после 3 мгновенных повторов, `UseMessageRetry(Immediate(3))`); `3dpaint.dlx`
   → `models.inbox.dlq` остаётся брокерским dead-letter для сообщений, которые
   отклоняет сам брокер (nack без requeue, истёкший TTL). Политика
   `dlq-retention` покрывает и `*_error`, и `*.dlq`. Очередь `models.inbox`
   MassTransit объявляет с теми же аргументами `x-dead-letter-*`, что и
   definitions (иначе брокер отвечает 406).
6. **Зависший Processing можно повторить.** `Processing → Uploaded` добавлен в
   `ModelStatusMachine` (раздел retry выше): `POST /api/models/{id}/retry`
   разрешён для `Failed` и для `Processing` старше
   `PROCESSING_STUCK_TIMEOUT_SECONDS` (default 900). Условный UPDATE по
   `(status, updated_at)` гарантирует ровно одну публикацию при параллельных
   запросах. Неповторяемые коды (`not_glb`, `size_mismatch`, `file_too_large`,
   `limit_exceeded`) → 409 с причиной. Событие от старой попытки, пришедшее
   после retry, consume'ится без применения (модель не в Processing) — оно не
   перезапишет новую попытку.
7. **`MODELS_FINALIZE_WITHOUT_PROCESSOR`** (default `false`) — TEMP-режим 6.1:
   синхронный finalize как в 5.2 и полное отсутствие messaging (нужен стенду
   интеграционных тестов Models). Удаляется в 6.3.
8. **Фейковый процессор 6.1** кладёт в S3 копию оригинала
   (`{owner}/{model}/processed/model.glb`) и сгенерированное PNG-превью
   (`{owner}/{model}/preview/preview.png`, 256×256, только стандартная
   библиотека) и публикует `ModelProcessed` со статистикой (vertex/face count,
   bbox min/max). 6.2 заменяет fake реальным рендером — контракт события не
   меняется.

## Поправка 6.1 (2): реализация, лицензия, header, S3 (2026-12-09)

Записано по итогам шага 6.1 (факты проверены в живом стенде и в nuget-метаданных).

1. **Лицензия MassTransit — 8.x, а не 9.x.** Проверено по метаданным nuget:
   `8.5.12` опубликован **2026-10-21** с `licenseExpression = Apache-2.0`;
   первая стабильная 9-я ветка — `9.0.0` (2026-02-07), у неё
   `licenseUrl = https://massient.com/license` (коммерческая), и последняя на
   сегодня `9.3.0` (2026-11-18) тоже. Вывод: **9.x — платная**, 8.x остаётся
   Apache-2.0. Мы запинены на `MassTransit`/`MassTransit.RabbitMQ`/
   `MassTransit.EntityFrameworkCore` **8.5.12**.
   **Срок поддержки 8.x официально не подтверждён**: страница
   `massient.com/license` из этой среды недоступна (`curl` не отвечает), а
   README репозитория (ветка `develop`) по-прежнему называет проект «Apache
   2.0» и не описывает окно поддержки. Наблюдаемый факт: 8.5.11 (2026-09-30)
   и 8.5.12 (2026-10-21) вышли **после** релиза 9.0, то есть линию 8.x пока
   сопровождают параллельно.
   **План выхода** (TD-45): до 6.3 следим за релизами 8.5.x; если поддержка
   прекратится — вариант A: коммерческая лицензия 9.x (оценить цену), вариант
   B: уход с MassTransit на `RabbitMQ.Client` + собственный Outbox-диспетчер
   (наш код уже почти не зависит от MT: `IModelEventPublisher`, EF Outbox
   таблицы и консьюмеры — тонкий слой). Решение — за человеком, не за агентом.
2. **Сырой JSON + `MT-MessageType`.** `UseRawJsonSerializer` +
   `UseRawJsonDeserializer` (иначе aio-pika не может разобрать конверт MT).
   Raw-сериализатор MT работает через Newtonsoft.Json и **игнорирует**
   `[JsonPropertyName]` System.Text.Json, поэтому контрактные record'ы несут
   ДВА атрибута (`JsonPropertyName` + `JsonProperty`) — wire-имена совпадают со
   схемами при любом сериализаторе.
   Тип сообщения MT определяет по заголовку **`MT-MessageType`** =
   `urn:message:{namespace}:{type}`. Python-издатель обязан его ставить
   (значение — CLR-имя типа из C#). Единственный источник значения —
   `contracts/events/message-types.json`; его сверяют оба теста:
   `services/models/tests/ContractSchemaConformanceTests.cs` (против реального
   CLR-namespace) и `services/processing/tests/test_schemas.py` (что реально
   отправляет publisher). Смена namespace/имени record'а ломает тест, а не
   конвейер.
   *Альтернатива без заголовка* (проверено, но не выбрано): по одной очереди на
   тип события (`models.inbox.processed`, `models.inbox.failed`), тогда тип
   известен из endpoint'а. Отвергнуто: это новая топология (ADR 0023 §Топология
   — одна очередь на сервис), больше сущностей в definitions и правах, и
   усложнение DLQ-разбора. Заголовок дешевле и оставлен.
3. **Права сервисных пользователей.** `models` пишет в свои обменники, читает
   `models.inbox` (+ `models.inbox.*` для error-очередей MT) и `3dpaint.dlx`;
   `processing` — зеркально. Управление (management API) — только `admin`,
   сервисные пользователи на mgmt API получают **401** (проверено живьём).
   MT объявляет очередь `models.inbox` с теми же `x-dead-letter-*`, что
   definitions, иначе брокер отвечает 406.
4. **`S3_ENDPOINT` процессора — `http://storage:9000`.** SeaweedFS в нашем
   compose слушает S3 API на 9000 (8333 — это filer/другой роли порт стека
   `caddy`/dev); ошибка в этом значении даёт `EndpointConnectionError` и
   `processing_error` на каждом файле. Конфигурация только через переменные
   окружения (ADR 0009), в коде путей нет.
5. **Диагностика конвейера.** Живая проверка (готовый GLB → `complete`) дала:
   `Processing` → через ~3 c `Ready`, в БД `glb_object_key`/`preview_object_key`
   заполнены, `vertex_count`/`face_count` = 8/12, `thumbnailUrl` непустой.
   Дубликат доставки обработался один раз (`ProcessedEvents`), удалённая во
   время обработки модель — consume без зацикливания и удаление артефактов,
   зависший `Processing` — свип `processing_timeout` → `/retry` 200.
6. **Python-консьюмер: ack/nack вручную.** `async with message.process()` сам
   подтверждает сообщение, поэтому вызов `ack()` внутри даёт
   «Message already processed» и брокер переотдаёт сообщение (двойная
   обработка). Обработчик шага 6.1 подтверждает вручную: успех → `ack`,
   `InvalidEventError` → `nack(requeue=False)` в DLQ, прочие ошибки → событие
   `*Failed` уже опубликовано, затем `nack(requeue=False)`.

## Поправка 6.3 (2026-12-09): TEMP-режим удалён, наблюдаемость

1. `MODELS_FINALIZE_WITHOUT_PROCESSOR` (и вместе с ним `ISynchronousFinalizer` /
   `SynchronousFinalizer`, `NotConfiguredModelEventPublisher`) удалены: Models
   всегда публикует `ModelUploaded` через Outbox и всегда потребляет
   `ModelProcessed`/`ModelProcessingFailed`. Стенд интеграционных тестов Models
   получает собственный брокер (`models-test-rabbitmq`) и **тестовый процессор**
   (`services/models/tests/TestProcessor.cs`), который применяет те же эффекты,
   что воркер (артефакты + статистика + Processing → Ready) — вместо обходного
   флага.
2. Наблюдаемость (в рамках ADR 0023, без внешних систем): `/health/ready`
   Processing (`broker`, `s3`, версия three, наличие ассетов, счётчики),
   периодическая строка `event=processing_metrics`, `modelId` + `correlationId` в
   каждом событии задачи, `make queues` (management API, только dev) и
   `make audit-storage` (отчёт по хранилищу). Процедуры — `docs/RUNBOOK.md`.

---

## Поправка 6.5c-3 (2026-12-14) — мульти-материальная версия в контрактах

Топология, права брокера и имена очередей/обменников НЕ меняются. Меняются две
формы полезной нагрузки:

1. **`TextureUpdated`** несёт список целей вместо одного файла:
   `targets: [{materialIndex, textureKey, width, height, sizeBytes}]`
   (`textureKey`/`width`/`height`/`sizeBytes` верхнего уровня удалены;
   `schemaVersion` остаётся 1 — контракт ещё не выходил за пределы проекта, а
   потребитель у нас один). Номер версии и `kind` остаются на верхнем уровне:
   версия применяется целиком.
2. **`ModelProcessed`** получил необязательные поля анализа UV:
   `uvOutOfRange`, `uvOverlapRatio`, `uvTiled`, `uvOverlap`, `uvOverlapLevel`
   (`none|symmetric|strong`).

Классификация сообщений в воркере (очередь общая) теперь смотрит на `targets`
(маркер мульти-материального события); поле `textureKey` поддерживается как
устаревший маркер, чтобы старые сообщения в очереди не попали в валидатор
`ModelUploaded`. Именно это совпадение («нет textureKey → значит ModelUploaded»)
отправило первые мульти-материальные события в DLQ — поймано e2e-прогоном.

Конформанс: `contracts/dotnet` + pydantic-модели + тесты схем
(`ContractSchemaConformanceTests`, `tests/test_schemas.py`) проверяют совпадение
наборов полей, типов и обязательности.
