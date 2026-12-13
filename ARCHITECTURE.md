# ARCHITECTURE.md — целевая архитектура 3DPAINT

Статус: **целевое состояние**. Реальное состояние кода описано в `docs/CURRENT_STATE.md`. Порядок перехода — в `IMPLEMENTATION_PLAN.md`.

## 1. Цели и не-цели

**Цели**
- Независимые сервисы: Frontend, Gateway, Auth, Models, Processing, AI.
- Тяжёлая обработка (превью, конвертация, AI) не блокирует пользовательские запросы.
- AI-сервис можно разрабатывать, деплоить и масштабировать (GPU) независимо; первая версия — заглушка, реальная функциональность позже.
- Большие 3D-файлы не проходят через прикладные сервисы.
- Хранилище файлов — S3-совместимое (в dev — SeaweedFS, ADR 0009); код сервисов не зависит от конкретной реализации.
- Модуль покраски 3D-моделей: пользователь рисует прямо на модели в браузере, результат сохраняется в текстурах (§13).
- Систему можно целиком поднять одной командой через Docker Compose.

**Не-цели (на этом этапе)**
- Kubernetes, service mesh, multi-region.
- Микросервисы ради микросервисов: если границу сервиса не удаётся обосновать, сервис не создаётся.
- Смена СУБД одновременно с разрезанием на сервисы.

## 2. Общая схема

```mermaid
flowchart TB
    Client["Браузер<br/>Frontend + Three.js"]
    Gateway["Gateway (YARP)<br/>routing, JWT, rate limit"]

    Client -->|"HTTPS /api/*"| Gateway
    Client -. "presigned PUT/GET" .-> S3
    Client -. "WebSocket (SignalR)" .-> Gateway

    Gateway --> Auth["Auth Service"]
    Gateway --> Models["Model Service"]

    Auth --> AuthDB[("auth DB")]
    Models --> ModelDB[("models DB<br/>+ Outbox")]
    Models --> S3[("S3-совместимое хранилище<br/>(SeaweedFS в dev)")]

    Models -->|events| MQ[["RabbitMQ"]]
    MQ -->|ModelUploaded| Proc["Processing Worker"]
    Proc <--> S3
    Proc -->|ModelProcessed / Failed| MQ

    MQ -->|AiJobRequested| AI["AI Service (GPU)"]
    AI <--> S3
    AI -->|AiJobCompleted / Failed| MQ

    MQ -->|results| Models
```

Ключевое отличие от наивной схемы: **Model Service — единственный владелец состояния модели.** Processing и AI не пишут в БД Models, они только публикуют события с результатами, а Models их применяет.

## 3. Сервисы

| Сервис | Ответственность | Владеет данными | Стек | Внешние зависимости |
|---|---|---|---|---|
| **Frontend** | UI, просмотр моделей (Three.js), покраска модели (§13), загрузка файлов напрямую в S3 | нет | Vite, TS, Three.js | Gateway, S3 (presigned) |
| **Gateway** | Единая точка входа, маршрутизация, проверка JWT, rate limit, CORS, correlation-id | нет | ASP.NET Core + YARP | Auth, Models |
| **Auth** | Регистрация, вход, refresh-токены, роли, выдача JWT, JWKS | `auth` DB | ASP.NET Core, Identity | PostgreSQL |
| **Models** (бывший монолит, ADR 0019) | Метаданные моделей, жизненный цикл, presigned URL, AI-задачи (как сущности), текстуры покраски (§13), права доступа | `models` DB | ASP.NET Core, EF Core, MassTransit | PostgreSQL, S3, RabbitMQ |
| **Processing** | Валидация файла, конвертация в GLB, генерация превью, статистика (вершины/грани/bbox); потребляет `TextureUpdated` — пересобирает GLB с новой текстурой (§13) | нет (stateless) | Python, trimesh / Blender headless | RabbitMQ, S3 |
| **AI** | Инференс над моделью, запись результата в S3 (первая версия — заглушка) | нет (stateless) | Python, PyTorch, FastAPI только для `/health` | RabbitMQ, S3, GPU |

### Правила взаимодействия
- Frontend → только Gateway (+ прямые запросы к S3-хранилищу по presigned URL).
- Gateway → Auth, Models. Никаких бизнес-правил в Gateway.
- Models, Auth **не вызывают** друг друга синхронно. Models знает только `userId` из JWT.
- Processing и AI общаются с остальными **только** через RabbitMQ и S3-хранилище.

> **Текущее состояние (strangler, после 3d.2, 2026-11-25, ADR 0017):** legacy-монолит `legacy/monolith` — **API-only** ASP.NET Core (JSON `/api/**`, `AddControllers` + `MapControllers()`, без Razor-видов и статики). Все маршрутизация и редиректы живут в Gateway **явно, без catch-all**: `/api/**` → монолит, `/spa/**` + `/assets/**` → frontend, `/` → `302 /spa/`, старые Razor-пути `/Home/**`, `/Account/**` (GET/HEAD) → `302 /spa/`, неизвестные → `404`. До выделения Auth/Models-сервисов (Фазы 4/5) монолит остаётся бэкендом `/api/**`.
>
> **Текущее состояние (после Фазы 4, 2026-11-28, ADR 0019):** монолит **фактически является Model Service** (чистый JSON API `/api/models/**` (+ `/api/files/**` — удалён в 5.5, ADR 0021 §11), S3, owner-check по JWT, свои миграции, валидация RS256 по JWKS Auth). **Решение (человек, 2026-11-28): НЕ создавать новый сервис с нуля — преобразовать монолит на месте**: Фаза 5 = 5.0 (переименование `legacy/monolith` → `services/models`, namespace `ThreePaint.Models`, .NET 10, `MONOLITH_*` → `MODELS_*`, без изменения поведения) → 5.1 (модель данных §4.2 + статус-машина §5) → 5.2 (presigned-загрузка) → 5.3 (SPA) → 5.4 (JWT-проверка в Gateway, TD-31) → 5.5 (удаление multipart, ADR 0021 §11).
- Один сервис не обращается к БД другого.

## 4. Данные

### 4.1 Auth DB
`Users`, `Roles`, `UserRoles`, `RefreshTokens` (хранится хэш токена, срок, отозван ли, замена при ротации). Пароли хранит ASP.NET Identity со стандартным хэшером (PBKDF2). **Перенос существующих пользователей не требуется** — в проде нет данных, которые нужно сохранить (решение 2026-11-22); хэши SHA-256 из монолита не мигрируются.

### 4.2 Models DB
```
Model
  Id (guid), OwnerId (guid, без FK на Auth), Name, Description?,
  Status (Pending|Uploaded|Processing|Ready|Failed),
  OriginalObjectKey, GlbObjectKey?, PreviewObjectKey?,
  OriginalFileName, ContentType, SizeBytes,
  VertexCount?, FaceCount?, BoundingBox? (jsonb), HasUv? (bool),
  FailureCode?, FailureReason?,
  CreatedAt, UpdatedAt

Таблица/столбцы: текущий стиль БД (таблицы PascalCase, столбцы snake_case —
как в существующих миграциях); изменение стиля без причины не требуется (решение 2026-11-28).

AiJob
  Id (guid), ModelId, OwnerId, Task (string), Params (jsonb),
  Status (Queued|Running|Succeeded|Failed),
  ResultObjectKey?, FailureReason?, CreatedAt, UpdatedAt

ModelTexture
  Id (guid), ModelId, Version (int), Kind (baseColor),
  ObjectKey, CreatedAt

OutboxMessage / InboxState   -- таблицы MassTransit EF Outbox
```

Текстуры покраски — §13.

### 4.3 S3-совместимое хранилище
S3-совместимое объектное хранилище (ADR 0009). В dev — SeaweedFS (`chrislusf/seaweedfs:4.54`, S3 API на порту 9000); в проде — любое S3-совместимое. Endpoint, регион, ключи и имя бакета — **только из конфигурации** (переменные окружения), в коде не хардкодятся.

Один bucket (имя конфигурируемое, dev: `userdata`).

```
{bucket}/
  {ownerId}/{modelId}/original/{fileName}
  {ownerId}/{modelId}/processed/model.glb
  {ownerId}/{modelId}/preview/preview.webp
  {ownerId}/{modelId}/ai/{jobId}/result.glb
  {ownerId}/{modelId}/textures/v{N}/baseColor.png   (покраска, §13)
```
- Bucket приватный. Доступ только по presigned URL с коротким сроком (5–15 мин).
- Lifecycle-правило: удалять объекты `original/` у моделей в статусе `Pending` старше 24 ч.

## 5. Жизненный цикл модели

```mermaid
stateDiagram-v2
    [*] --> Pending: POST /models (создана запись)
    Pending --> Uploaded: POST /models/{id}/complete
    Uploaded --> Processing: ModelUploaded обработан Processing
    Processing --> Ready: ModelProcessed
    Processing --> Failed: ModelProcessingFailed
    Pending --> Failed: истёк срок загрузки
    Failed --> Uploaded: повторная обработка (retry)
```

Переходы выполняет **только** Model Service. Недопустимый переход отклоняется и логируется.

## 6. Ключевые потоки

### 6.1 Загрузка модели
```mermaid
sequenceDiagram
    participant C as Browser
    participant G as Gateway
    participant M as Models
    participant S as S3 storage
    participant Q as RabbitMQ
    participant P as Processing

    C->>G: POST /api/models {name, fileName, size, contentType}
    G->>M: (JWT проверен)
    M->>M: Model(Status=Pending)
    M-->>C: {modelId, uploadUrl (presigned PUT)}
    C->>S: PUT файл (напрямую)
    C->>G: POST /api/models/{id}/complete
    M->>S: HEAD объекта (проверка размера/существования)
    M->>M: Status=Uploaded + Outbox(ModelUploaded)
    M-->>C: 202 Accepted
    M->>Q: ModelUploaded
    Q->>P: ModelUploaded
    P->>S: GET original
    P->>P: валидация, GLB, превью
    P->>S: PUT model.glb, preview.webp
    P->>Q: ModelProcessed
    Q->>M: ModelProcessed
    M->>M: Status=Ready
    M-->>C: уведомление (SignalR / polling)
```

### 6.2 AI-задача
1. `POST /api/models/{id}/ai-jobs {task, params}` → Models создаёт `AiJob(Queued)` и через Outbox публикует `AiJobRequested`.
2. AI Service берёт сообщение из **своей** очереди, читает вход из S3, пишет результат в S3, публикует `AiJobCompleted` или `AiJobFailed`.
3. Models обновляет `AiJob`, уведомляет клиента.

Очередь AI отдельная: GPU-воркеры масштабируются независимо, долгие задачи не блокируют Processing.

### 6.3 Аутентификация
1. `POST /api/auth/login` → access-токен (JWT, RS256, 15 мин) + refresh-токен (httpOnly, Secure, SameSite cookie, ротация при каждом обновлении).
2. Auth публикует публичные ключи на `/.well-known/jwks.json`.
3. Gateway и Models проверяют подпись **локально** по JWKS (с кэшем). Запросов в Auth на каждый вызов нет.
4. Claims: `sub` (userId), `role`, `exp`, `iss`, `aud`.

### 6.4 Покраска (сохранение текстуры)
```mermaid
sequenceDiagram
    participant B as Browser (Three.js)
    participant G as Gateway
    participant M as Models
    participant S as S3 storage
    participant Q as RabbitMQ
    participant P as Processing

    B->>G: POST /api/models/{id}/textures
    G->>M: (JWT проверен)
    M-->>B: {textureId, version, uploadUrl (presigned PUT)}
    B->>S: PUT текстура (напрямую)
    B->>G: POST /api/models/{id}/textures/{textureId}/complete
    M->>S: HEAD объекта
    M->>M: ModelTexture (новая версия) + Outbox(TextureUpdated)
    M-->>B: 202 Accepted
    M->>Q: TextureUpdated
    Q->>P: TextureUpdated
    P->>P: применить текстуру, пересобрать GLB, превью
    P->>S: PUT model.glb, preview.webp
    P->>Q: ModelProcessed (обновлённое превью)
```

Подробности — §13.

## 7. Контракты

### 7.1 События (RabbitMQ)
Источник истины — JSON Schema в `contracts/events/`. На её основе поддерживаются C# records (`contracts/dotnet`) и pydantic-модели в Python.

Общие поля каждого события: `eventId` (guid), `correlationId` (guid), `occurredAt` (ISO-8601 UTC), `schemaVersion` (int).

| Событие | Издатель | Потребитель | Полезная нагрузка |
|---|---|---|---|
| `ModelUploaded` | Models | Processing | `modelId`, `ownerId`, `objectKey`, `originalFileName`, `sizeBytes`, `contentType` |
| `ModelProcessed` | Processing | Models | `modelId`, `glbKey`, `previewKey`, `vertexCount`, `faceCount`, `boundingBox` |
| `ModelProcessingFailed` | Processing | Models | `modelId`, `code`, `reason` |
| `TextureUpdated` | Models | Processing | `modelId`, `textureVersion`, `textureKind`, `objectKey` | Processing пересобирает GLB с новой текстурой и обновляет превью (§13) |
| `AiJobRequested` | Models | AI | `jobId`, `modelId`, `ownerId`, `task`, `params`, `inputKey` |
| `AiJobCompleted` | AI | Models | `jobId`, `modelId`, `resultKey`, `metrics` |
| `AiJobFailed` | AI | Models | `jobId`, `modelId`, `code`, `reason` |

Правила:
- Изменять схему можно только **обратно-совместимо** (добавление необязательных полей). Ломающее изменение = новая версия события.
- Потребитель игнорирует неизвестные поля.
- Консьюмеры идемпотентны (повторная доставка не меняет результат). Ключ идемпотентности — `eventId` либо `(modelId, статус)`.
- Для очередей, читаемых Python-сервисами, MassTransit настраивается на **raw JSON** (без собственного конверта). Решение фиксируется в ADR.
- У каждой очереди есть dead-letter queue и ограниченное число повторов с задержкой.

### 7.2 HTTP API (внешнее, через Gateway)
Префикс `/api`. Каждый сервис публикует OpenAPI; из него генерируется клиент фронтенда.

| Маршрут | Сервис | Доступ |
|---|---|---|
| `POST /api/auth/register`, `/login`, `/refresh`, `/logout` | Auth | публично |
| `GET /api/auth/me` | Auth | JWT |
| `GET /api/models` | Models | JWT (только свои) |
| `POST /api/models` | Models | JWT |
| `POST /api/models/{id}/complete` | Models | JWT, владелец |
| `GET /api/models/{id}` | Models | JWT, владелец |
| `GET /api/models/{id}/download-url` | Models | JWT, владелец |
| `GET /api/models/{id}/textures` | Models | JWT, владелец |
| `POST /api/models/{id}/textures` (presigned PUT) | Models | JWT, владелец |
| `POST /api/models/{id}/textures/{textureId}/complete` | Models | JWT, владелец |
| `DELETE /api/models/{id}` | Models | JWT, владелец |
| `POST /api/models/{id}/ai-jobs`, `GET /api/ai-jobs/{id}` | Models | JWT, владелец |
| `/hubs/models` (SignalR) | Models через Gateway | JWT |

Ошибки: `ProblemDetails`. Пагинация: `?page=&pageSize=`. Версионирование: префикс в пути, когда понадобится (`/api/v2/...`).

## 8. Безопасность
- Все загружаемые файлы — **недоверенный ввод**: проверка типа по содержимому, лимит размера (конфигурируемый), лимит числа полигонов, таймаут обработки, обработка в контейнере без лишних прав и без доступа в интернет.
- Браузерная сторона (3D-вьюер): контент GLB недоверен — внешние URI из файла не уходят в сеть (доверенный `LoadingManager`), декодеры сжатия (Draco/Meshopt/KTX2) — только локальные ассеты того же origin, без CDN (ADR 0014).
- Presigned URL короткоживущие и привязаны к конкретному ключу объекта.
- Авторизация на уровне ресурса: пользователь видит и меняет только свои модели.
- Rate limiting на Gateway (вход, создание моделей).
- TLS-контур (ADR 0016): наружный трафик — только через Caddy (профиль `https`); LAN — внутренний CA Caddy (клиенты ставят корневой сертификат один раз), production — Let's Encrypt; **HSTS только в production**. `X-Forwarded-For` (ключ rate limiting) доверяется только с фиксированного IP Caddy (`KNOWN_PROXIES`), а не с подсети — подделка ключа с хоста невозможна.
- Секреты только через переменные окружения / Docker secrets, не в образах и не в git.
- Сети Docker: `public` (gateway, frontend), `internal` (всё остальное). Брокер, БД и S3-хранилище наружу не публикуются (кроме dev-профиля).
- CORS — явный список origin.

## 9. Наблюдаемость
- **Логи:** структурированные JSON (Serilog / structlog), с `correlationId` и `traceId`.
- **Трейсы и метрики:** OpenTelemetry во всех сервисах. Trace context передаётся в заголовках сообщений RabbitMQ.
- **Health:** `/health/live`, `/health/ready` в каждом сервисе. Compose использует их в `healthcheck`.
- **Метрики очередей:** длина, время в очереди, число сообщений в DLQ. Алерт при росте DLQ.
- Стенд для разработки: один контейнер с коллектором и UI (Seq / Jaeger / Grafana LGTM — решается в ADR).

## 10. Окружения и развёртывание
- Локально и на сервере — Docker Compose. Профили: `core` (gateway, frontend, auth, models, db, storage, rabbitmq), `processing`, `ai` (требует GPU).
- Образы: multi-stage, непривилегированный пользователь, фиксированные теги базовых образов.
- Миграции БД выполняются отдельным one-shot контейнером до старта сервиса.
- Порты по умолчанию (dev):

| Компонент | Порт |
|---|---|
| Gateway (публичный вход) | 8080 |
| Frontend (dev-сервер Vite / nginx) | 3000 / 80 |
| Auth | 5001 (внутренний) |
| Models | 5002 (внутренний) |
| PostgreSQL | 5432 (только dev) |
| RabbitMQ AMQP / UI | 5672 / 15672 (только dev) |
| S3-хранилище (SeaweedFS: S3 API / Filer) | 9000 / 8888 (только dev) |

Профиль `https` (ADR 0016) добавляет Caddy: наружу публикуются только его
порты (`HTTP_PORT`/`HTTPS_PORT`/`S3_HTTPS_PORT` на `BIND_ADDR`), Gateway и S3
остаются loopback-only; в lan-режиме сайт — на `:443`, S3 — на `:9443`, в
prod-режиме оба — на `:443` (SNI-роутинг).

## 11. Принятые решения (кратко; подробности в `docs/adr/`)

| # | Решение | Причина |
|---|---|---|
| 0001 | Монорепозиторий | Один разработчик/небольшая команда, общие контракты, атомарные изменения |
| 0002 | Strangler pattern: Gateway перед монолитом, сервисы выделяются по одному | Система остаётся рабочей на каждом шаге |
| 0003 | Прямая загрузка в S3-хранилище по presigned URL | Большие файлы не должны идти через сервисы |
| 0004 | RabbitMQ + MassTransit, raw JSON для Python-очередей | Зрелая поддержка в .NET, Outbox, retry, DLQ |
| 0005 | Models — единственный владелец статуса модели | Одна точка записи, простая консистентность |
| 0006 | AI запускается отдельной задачей из Models, не цепочкой из Processing | Независимое масштабирование GPU, долгие задачи |
| 0007 | JWT (RS256) + JWKS, локальная валидация | Auth не становится узким местом |
| 0008 | GLB как единый формат отдачи в браузер | Нативная поддержка в Three.js |
| 0009 | Хранилище файлов — S3-совместимое (SeaweedFS в dev) | `minio/minio` недоступен в Docker Hub; код не зависит от реализации S3, endpoint/регион/ключи/бакет — из конфигурации |
| 0010 | Покраска: версионные текстуры, оригинал модели неизменяем | Пользователь рисует в браузере (Three.js, UV→canvas); каждое сохранение — новая версия в S3; Processing пересобирает GLB |
| 0016 | TLS-контур — Caddy (профиль `https`): LAN — внутренний CA, prod — Let's Encrypt, HSTS только в prod; XFF доверять только фиксированному IP Caddy | Одна точка TLS для сайта и S3; наружу виден только Caddy; rate limiting не подделывается через XFF |

## 12. Открытые вопросы

**Ответы получены (Фаза 0 — код; решения человека — 2026-11-22):**

1. ~~Какая СУБД и какие две базы?~~ — Одна PostgreSQL-база (`DB`) + S3-объектное хранилище. «Две базы» из постановки в коде не существуют.
2. ~~Где хранятся файлы?~~ — В S3-хранилище (в dev — SeaweedFS), ключи `{userId}/{fileId}{ext}` + SVG-«превью». В `data/` и `wwwroot/` только статика и демо-модели, пользовательских файлов нет.
4. ~~Версия .NET~~ — `net8.0` (подтверждено в коде и сборкой).
5. ~~Есть ли данные, которые нельзя потерять?~~ — **Нет.** В проде нет пользователей/файлов, которые нужно сохранять. Миграция паролей из SHA-256 не требуется: Auth Service сразу на ASP.NET Identity, Фаза 5c (миграция данных) отменена.
6. ~~Внешние провайдеры Google/GitHub?~~ — Нет, пока декоративные кнопки. Не реализуем.
8. ~~Paint-функционал?~~ — Да: пользователь рисует прямо на 3D-модели в интерактивном предпросмотре (Three.js), результат сохраняется в текстурах модели. Проект — §13 и ADR 0010.
9. ~~AI-сервис, первая версия?~~ — Заглушка (контракт + воркер, Фаза 9); реальная функциональность — позже, по отдельной договорённости.
3. ~~Какие форматы 3D-файлов нужно поддерживать?~~ — **v1: только GLB и glTF со встроенными ресурсами.** Остальные форматы (OBJ/STL/FBX/PLY) — позже, как конвертация в GLB в Processing. Текущий whitelist расширений в монолите не расширяется (решение человека, 2026-11-22).
7. ~~Максимальный размер загружаемого файла?~~ — **100 МБ; значение в конфигурации (`MAX_UPLOAD_BYTES`)** (решение человека, 2026-11-22).
13. ~~Модели без UV-развёртки?~~ — **v1: Paint для них недоступен** — кнопка покраски отключена с пояснением; авто-развёртка (`xatlas`) не делается (решение человека, 2026-11-22; см. §13.5, ADR 0010).

**Ожидают решения человека:** нет.

## 13. Модуль покраски 3D-моделей (Paint)

Статус: **проектирование** (2026-11-22, ADR 0010). Реализация — Фаза 6.5 плана (после Фазы 6).

**Что это:** пользователь рисует прямо на 3D-модели в интерактивном предпросмотре Three.js. Результат сохраняется в текстурах модели. Оригинальный файл модели **никогда не перезаписывается**.

### 13.1 Клиент

- Модуль `frontend/src/features/paint` (создаётся на Фазе 3, расширяется на Фазе 6.5).
- Рисование: raycast по модели → UV-координаты точки попадания → 2D-отрисовка на canvas-текстуре. Инструменты первой версии: кисть (цвет, размер), ластик, undo/redo.
- Модели без UV: кнопка покраски **отключена с пояснением** (v1, решение §12 п.13); флаг `hasUv` приходит из Model Service (см. §13.5).
- Исходная текстура: baseColor (map) первого материала модели; если текстуры нет — canvas создаётся с нулевым цветом (или цветом по умолчанию из конфига).
- Сохранение: canvas → PNG → presigned PUT в S3 (тот же паттерн, что загрузка модели) → `POST .../complete`.

### 13.2 Хранение и данные

- Текстуры — отдельные объекты в S3: `{ownerId}/{modelId}/textures/v{N}/baseColor.png`.
- Новая сущность Models DB: `ModelTexture (Id, ModelId, Version, Kind, ObjectKey, CreatedAt)`; `Version` увеличивается на каждое сохранение.
- Оригинальная модель неизменяема: каждая сохранённая покраска создаёт новую версию текстуры, а не перезаписывает файл.
- Актуальная версия — максимум `Version` по модели.

### 13.3 API (Models)

- `GET /api/models/{id}/textures` — список версий текстур.
- `POST /api/models/{id}/textures` → `{textureId, version, uploadUrl}` (presigned PUT). Тело: `{kind: "baseColor"}` — расширяемо на другие слои.
- `POST /api/models/{id}/textures/{textureId}/complete` — подтверждение загрузки: запись активна, публикуется событие `TextureUpdated` (Outbox).
- Авторизация: только владелец модели.

### 13.4 Processing

- Консьюмер `TextureUpdated`: скачивает GLB и новую текстуру, применяет текстуру к материалу, сохраняет пересобранный GLB (новый ассет) и обновлённое превью, публикует `ModelProcessed`.
- Результат: после сохранения покраски превью модели показывает раскрашенную модель.

### 13.5 Модели без UV-развёртки (решение, 2026-11-22)

- Без UV-развёртки raycast→UV невозможен, покраска «по поверхности» не работает.
- **Решение v1:** Paint для моделей без UV **недоступен** — кнопка покраски отключена с пояснением. Авто-развёртка (`xatlas`) в v1 **не делается**.
- Механика: Processing при обработке модели определяет наличие UV (TEXCOORD в glTF-примитивах) и сохраняет флаг `hasUv` в `Model`; frontend по флагу отключает кнопку покраски. Если флаг неизвестен (модель не обработана) — кнопка также отключена.
- Авто-развёртка остаётся возможным развитием после v1 (новый ADR + отдельная задача).

### 13.6 Уточнения (2026-12-09, задача B; ADR 0010 «Дополнение»)

- **Хранение:** append-only версии растров (`textures/v{N}/`); журнал штрихов
  (op-log) отклонён для v1 (обоснование — ADR 0010 §6), возможен как
  дополнительный слой для совместной работы.
- **Формат/размеры:** PNG в S3 (экспорт canvas, без потерь), при пересборке
  GLB текстура перекодируется в WebP q90; полотно 1024 по умолчанию, 2048
  для моделей с исходником ≥2048, 4096 — только по подтверждению и с
  предупреждением о памяти; серверные лимиты `MAX_TEXTURE_DIMENSION`,
  `MAX_TEXTURE_UPLOAD_BYTES`.
- **Кисть:** raycast по модели → UV → canvas 2D; кисть/ластик/пипетка/заливка
  по маске; undo/redo — снимки полотна с бюджетом (≤10 при 1024², ≤4 при
  4096²); рисование по dirty-rect, `needsUpdate` не чаще кадра.
- **UV:** `hasUv` (6.2) — единственный источник решения; отказ и на клиенте
  (кнопка), и на сервере (`409 texture_requires_uv`).
- **Статусы:** `ModelTexture.Status ∈ {Pending, Applied, Superseded, Failed}`;
  `Model.status` остаётся статусом модели; `Pending` старше TTL удаляется
  свипом.
- **Откат:** активация старой версии создаёт новую (`RestoredFromVersion`),
  история не переписывается.
- **Конфликты:** `baseVersion` в запросах + `409 texture_version_conflict`
  с `currentVersion`; автослияния нет, SPA предлагает открыть актуальную.
- **Ретенция:** `PAINT_KEEP_VERSIONS` (20) + `Pinned`; удаление модели
  удаляет её объекты; сироты видны через `make audit-storage`.
- **Сегментация:** маски (ADR 0025) — слой поверх; Paint умеет «залить класс
  цветом», обратной зависимости нет.
- **API/события/миграции/оценки/риски/тесты:** ADR 0010 §13–16 (полный
  список `ModelTexture`, `TextureUpdated`, `TextureUpdateFailed`,
  расширение `ModelProcessed` полем `textureVersion`).

### 13.7 Ответы человека (2026-12-09, ADR 0010 §17)

4096 — только с подтверждением и предупреждением о памяти; черновик в
IndexedDB, `Pinned`, `PAINT_KEEP_VERSIONS=20` и «без переноса/поворота текстуры
в v1» — приняты по умолчанию с рекомендацией ADR и пересмотром при реализации
(контракты API/событий не меняются). Порядок работ: 6.3 → сцена входа → Paint →
сегментация → публичный деплой.

## 14. Платформа сегментации (ADR 0025, проектное предложение)

- **Реестр:** манифест `services/seg-<id>/manifest.json` — источник истины
  (id, version, title, description, входы, `paramsSchema` (JSON Schema для
  формы), выходы (топология, классы, цвета, превью), требования (CPU/GPU,
  память, ожидаемое время), лицензии, образ, очередь). Схема проверяется в CI и
  при старте каталога; БД для реестра нет.
- **Воркеры:** один контейнер = один алгоритм одной версии, своя очередь
  `<algorithmId>.inbox` + DLQ, сеть только S3 + брокер, лимиты и таймауты, `ack`
  только после записи результата — тот же шаблон, что Processing (ADR 0024).
- **События:** `SegmentationRequested` (Outbox Models) → `SegmentationCompleted`
  / `SegmentationFailed` (+ `SegmentationCancelled`); коды ошибок — в общем
  словаре `failure-codes.json`.
- **Данные:** `SegmentationJob` в Models (статусы `Queued/Running/Succeeded/
  Failed/Cancelled`, `AlgorithmId/Version`, `ParamsJson`, `InputKey/InputHash`,
  `ParamsHash`, `ResultKey`, `ClassesJson`, метрики) + кэш по
  `(ModelId, AlgorithmId, Version, InputHash, ParamsHash)`.
- **Результат:** `{ownerId}/{modelId}/segmentation/{jobId}/result.json` —
  метки `uint32` по вершинам или граням, справочник классов с цветами, метрики;
  ключ привязан к `inputHash` (воспроизводимость).
- **API:** `GET /api/segmentation/algorithms`, `POST /api/models/{id}/segmentations`,
  `GET /api/segmentations/{id}`, `GET /api/models/{id}/segmentations`,
  `GET /api/segmentations/{id}/result`, `DELETE /api/segmentations/{id}`.
- **Вьюер:** слой с цветом по классам, легенда, переключатель, «только выбранный
  класс»; связь с Paint односторонняя («залить класс цветом», ADR 0010 §12).
- **Шаблон:** `services/seg-example` (манифест + воркер-заглушка со случайными
  классами) — проектный эскиз для проверки платформы без ML.
- **Оценка/риски/тесты:** ADR 0025 §14–16. Открытые вопросы —
  `docs/design/SEGMENTATION_QUESTIONS.md`.


### 14.1 Ответы человека (2026-12-09, ADR 0025 §17)

- **Язык:** Python + PyTorch (ML), C#/C++ (не-ML); платформа язык-независима
  (манифест + события + S3), два шаблона воркеров (§12.1 ADR 0025), нативный
  воркер обязан сам ставить/проверять `MT-MessageType` и использовать raw JSON.
- **Вход/выход:** вход — целый меш; выход — всегда исходная топология
  (`source: point-cloud-with-mapping` + `mapping` для облака), Models проверяет
  число меток и отклоняет `result_mismatch`.
- **Формат:** `result.json` + расширяемые артефакты (реестр `glb|stl|3mf|ply|
  json|png|webp`), presigned GET, лимиты числа/размера; разрезание по классам —
  постобработчик экспорта (`services/export`), STL/3MF — только контракт в v1.
- **Время/режим:** пакетно; `SegmentationProgress`, отмена (`SegmentationCancelled`
  + флаг `cancelKey` между этапами), `maxSeconds` (по умолчанию 3600) и
  хард-таймаут воркера.
### 14.2 Ответы человека, второй раунд (2026-12-09, ADR 0025 §18)

- **Железо:** 2×RTX 3060, `requirements.device: gpu|cpu` + `vramMB`; GPU-воркер =
  один контейнер на карту (`device_ids`), 1 задача на карту; CPU-алгоритмы
  обязательны; профили compose `seg` и `gpu` не входят в `make up`; без GPU
  алгоритм `available:false` с причиной.
- **Выход:** не обязан быть GLB; число полигонов может расти; модель может быть
  разбита на части; метки — всегда в исходной топологии.
- **Вьюер частей (§11.1):** `kind=mesh-parts`, GLB с узлом на класс (имя =
  `classId`), ползунок «Разнести» (смещение вдоль `центр части − центр модели`,
  `K ≈ 0.35` диагонали bbox), чекбоксы видимости, легенда, «только класс»,
  нативный range с `aria-valuetext`; артефакт делает алгоритм или
  постобработчик `parts`.
- **Печать:** метки — поверхность, печать требует замкнутого тела; варианты
  (крышки, объёмное разрезание, одноцветная печать + покраска, цветной 3MF) —
  гипотезы; очерёдность: просмотр+разъезд → пробный экспорт STL в zip и ручная
  проверка в слайсере → решение про manifold. В v1 экспорта нет.
- **Хранение:** `SEGMENTATION_KEEP_RESULTS=1` (последний результат), привязка к
  версии модели, устаревший результат помечается.
- **Алгоритм+версия:** каталог с версиями, `algorithmVersion` в запросе,
  страница «Об алгоритмах» из манифестов, метрик качества нет и не будет.
- **Веса:** том `:ro`, sha256+лицензия в манифесте, только собственные/MIT,
  пользовательских алгоритмов нет.
- **`UserLimits`** (Models) как точка расширения: `maxUploadBytes`,
  `maxConcurrentSegmentationJobs=2`, `maxTextureSize`, `maxTextureVersions`;
  сейчас единый тариф из конфигурации.
- **Инфра:** тот же брокер/vhost, отдельные учётки на воркер (только своя
  очередь), первый срез в профиле `seg`.
- **Порядок:** 6.3 → сцена входа → Paint → сегментация (каркас, затем
  алгоритмы) → публичный деплой (TD-49).
