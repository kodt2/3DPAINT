# RUNBOOK: конвейер обработки (Фаза 6)

Операционные процедуры для RabbitMQ + Models + Processing. Значения переменных —
`infra/env/.env.example`, архитектура — `ARCHITECTURE.md` §7.1 и ADR 0023/0024.

## 0. Быстрая диагностика

```bash
make queues          # глубина очередей и DLQ (dev; в prod портов нет — см. ниже)
make audit-storage   # отчёт: объекты в S3 без строки в БД и наоборот (ничего не удаляет)
docker compose -f infra/compose.yml logs -f processing models
curl -s localhost:8080/health/ready | python3 -m json.tool   # gateway: JWKS + апстримы
curl -s localhost:8081/health/ready                          # models (dev-порт)
# Processing: /health/ready внутри сети (порт не публикуется):
docker compose -f infra/compose.yml exec processing \
  python -c "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:8080/health/ready').read().decode())"
```
`/health/ready` Processing отдаёт `broker`, `s3`, `three_version`,
`renderer_assets` и счётчики (`metrics`: обработано, ошибки по кодам, среднее
время). Раз в `PROCESSING_METRICS_INTERVAL_SECONDS` та же сводка пишется в лог
строкой `event=processing_metrics` (JSON, без внешних систем мониторинга).

## 1. Очереди и DLQ

```bash
make queues
```
Скрипт печатает по каждой очереди `messages / unacked / consumers` и помечает
`.dlq`/`_error`, у которых есть сообщения. Использует management API на
loopback-порту, который существует **только в dev** (`infra/compose.override.yml`).
В production портов у брокера нет по определению (ADR 0023, `make check-prod`):
там смотрите метрики брокера через принятый у вас доступ (SSH/port-forward к
management-порту внутри сети), правила — те же.

Что означают очереди:

| очередь | смысл |
|---|---|
| `processing.inbox` | задания `ModelUploaded`, ждут воркер |
| `processing.inbox.dlq` | сообщения, отвергнутые брокером (TTL 7 дней) |
| `models.inbox` | события `ModelProcessed` / `ModelProcessingFailed` |
| `models.inbox_error` | сообщения, которые MassTransit не смог обработать после 3 мгновенных повторов |
| `*.dlq` | общий dead-letter обменник `3dpaint.dlx` |

## 2. Разбор DLQ

DLQ — это сохранённые сообщения, их можно прочитать и переопубликовать.

```bash
# 1) посмотреть сообщение (dev, через management API)
source infra/.env
curl -s -u "admin:$RABBITMQ_ADMIN_PASSWORD" \
  "http://127.0.0.1:${RABBITMQ_MGMT_PORT:-15672}/api/queues/3dpaint/processing.inbox.dlq/get" \
  -H 'content-type: application/json' \
  -d '{"count":1,"ackmode":"ack_requeue_false","encoding":"auto"}' | python3 -m json.tool
```
`payload` — исходное событие (JSON), `properties.headers.MT-MessageType` — тип
сообщения. Типичные причины: невалидный JSON (код `InvalidEventError`), тип без
потребителя, ошибка в потребителе после 3 повторов.

* **Невалидное сообщение** (битый JSON, неизвестный `schemaVersion`) — чинить
  нечего: удалите его (повторите тот же запрос с `ackmode: ack_requeue_false`),
  а причину ищите на стороне издателя.
* **Исправимое** (например, лежал S3) — переопубликуйте то же тело в исходный
  обменник:
  ```bash
  # тело из шага 1, обменник = MT-MessageType, routing key = имя обменника
  curl -s -u "admin:$RABBITMQ_ADMIN_PASSWORD" \
    "http://127.0.0.1:${RABBITMQ_MGMT_PORT:-15672}/api/exchanges/3dpaint/ModelUploaded/publish" \
    -H 'content-type: application/json' \
    -d '{"properties":{"headers":{"MT-MessageType":"urn:message:ThreePaint.Contracts.Events:ModelUploaded"}},"routing_key":"ModelUploaded","payload":"<JSON>","payload_encoding":"string"}'
  ```
  Идемпотентность консьюмеров гарантирует, что повтор не испортит состояние
  (маркер `ProcessedEvents`).
* **Очистка очереди целиком** (осознанно, только dev/stend):
  ```bash
  curl -s -u "admin:$RABBITMQ_ADMIN_PASSWORD" -X DELETE \
    "http://127.0.0.1:${RABBITMQ_MGMT_PORT:-15672}/api/queues/3dpaint/processing.inbox.dlq/contents"
  ```
  В production это необратимая операция — сначала сохраните выгрузку.

## 3. Processing остановлен

Симптомы: `processing.inbox` растёт, модели остаются `Processing`.

```bash
docker compose -f infra/compose.yml -f infra/compose.override.yml ps processing
docker compose -f infra/compose.yml -f infra/compose.override.yml logs --tail 100 processing
docker compose ... restart processing          # обычный перезапуск
```
Пока воркер лежит, ничего не теряется: события ждут в очереди (и в Outbox, если
упал сам брокер). После старта воркер дообработает очередь.

Если модель «зависла» дольше `PROCESSING_TIMEOUT_MINUTES` (по умолчанию 30), её
переведёт в `Failed(processing_timeout)` фоновая задача Models — тогда появится
кнопка «Повторить».

## 4. Повторить обработку вручную

```bash
curl -s -b cookies.txt -H "Origin: http://localhost:8080" \
  -X POST http://localhost:8080/api/models/<id>/retry
```
Правила: повторяются `Failed` и `Processing` старше
`PROCESSING_STUCK_TIMEOUT_SECONDS`; постоянные причины (`not_glb`, `corrupt`,
`limits_exceeded`, `unsupported_extension`, `unsupported_compression`) → 409 с
`failureCode` и в SPA кнопки нет. Внутри — условный UPDATE по
`(status, updated_at)`, поэтому два одновременных запроса публикуют ровно одно
событие.

## 5. Лимиты

Все лимиты — переменные окружения (`infra/env/.env.example`), менять в
`infra/.env` и перезапускать затронутый сервис:

| переменная | смысл |
|---|---|
| `MAX_UPLOAD_BYTES` | максимальный размер загружаемого файла (Gateway + Models) |
| `MAX_PROCESSING_BYTES` | максимум для обработки |
| `MAX_VERTICES`, `MAX_POLYGONS`, `MAX_MESHES`, `MAX_MATERIALS`, `MAX_TEXTURES`, `MAX_TEXTURE_BYTES`, `MAX_TEXTURE_DIMENSION`, `MAX_NODE_DEPTH`, `MAX_GLTF_JSON_BYTES` | структурные лимиты парсера |
| `PARSER_MEMORY_LIMIT_MB` | `RLIMIT_AS` процесса разбора |
| `PROCESSING_TIMEOUT_SECONDS`, `PROCESSING_TASK_TIMEOUT_SECONDS` | дедлайн прогона и дочерней задачи (рендер) |
| `PROCESSING_TIMEOUT_MINUTES`, `PROCESSING_SWEEP_INTERVAL_SECONDS`, `PROCESSING_STUCK_TIMEOUT_SECONDS` | свип «зависших» моделей и ручной повтор |

После изменения лимитов: `docker compose ... up -d processing models` (клиент
подхватит новые значения таймаута через `/api/config` сам).

## 6. Осиротевшие объекты в хранилище

```bash
make audit-storage     # только отчёт: orphaned = в S3 без строки, missing = строка без объекта
```
Скрипт ничего не удаляет. Норма: `orphaned = 0`, `missing = 0`. Осиротевшие
объекты появляются после отменённых/упавших загрузок (модель удалена, а объект
остался) или при ручном вмешательстве; удалять их — только вручную и осознанно:

```bash
docker compose exec -T storage sh -c 'rm /data/...'   # или aws s3 rm --endpoint-url ...
```
`missing` — тяжелее: строка ссылается на удалённый объект (вьюер/скачивание
сломаны). Лечение: `retry` модели (пересоздаст артефакты) либо удаление строки.

## 7. Больше воркеров (реплики) и ограничения

```bash
docker compose -f infra/compose.yml -f infra/compose.override.yml up -d --scale processing=3 processing
```
Каждый воркер читает очередь с `PROCESSING_PREFETCH=1` («одна задача за раз на
воркер», ADR 0024) — это требование сохраняется, масштабирование идёт репликами.
Учитывайте ресурсы: `cpus`, `mem_limit`, `pids_limit` в compose (по умолчанию
4 CPU / 3 ГБ / 512 pids на реплику) и что рендер — CPU-bound (SwiftShader).

Защитный клапан при подозрении на утечку в долгоживущем процессе:
`PROCESSING_MAX_TASKS=200` — воркер сам завершится после 200 задач, а
restart-политика поднимет свежий контейнер (событие
`processing_worker_recycling` в логе).

## 8. Безопасность и известные ограничения

* Chromium внутри Processing запускается с `--no-sandbox` (zygote не стартует в
  контейнере без `CAP_SYS_ADMIN`/userns). Компенсации: non-root, read-only
  rootfs, `cap_drop: ALL`, `no-new-privileges`, tmpfs, внутренняя сеть
  (`processing-net`, `internal: true` — доступны только S3 и брокер), запрет
  внешних URI, DNS-блок, жёсткие таймауты и лимиты. Это **предусловие деплоя**
  (TD-49): перед продом выбрать seccomp-профиль, отдельный хост или gVisor.
* Внешние URI в glTF запрещены на трёх уровнях (валидатор, URL-modifier,
  DNS) — при разборе инцидентов это ожидаемое поведение, а не баг.
* Секреты — только в `infra/.env` (не коммитится); в логах нет тел файлов и
  токенов.
