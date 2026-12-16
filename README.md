# 3DPAINT Studio

Интерактивная веб-платформа для 3D-раскрашивания моделей. Проект совмещает в себе элементы геймификации, алгоритмы обработки мешей и современные веб-технологии.

🔗 **[Живое демо](https://3dpaint.tw1.su/)**

---

## О проекте
Данный проект разработан в рамках научно-практической работы. Основная идея — перенос механики "раскрасок по номерам" в трехмерное пространство.

### Ключевые особенности:
* **Интерактивный 3D-движок**: Рендеринг и манипуляция моделями в реальном времени с помощью **Three.js**.
* **Backend на ASP.NET Core**: Надежная архитектура с разделением зон ответственности и авторизацией.
* **Система сегментации для раскраски по номерам**: В разработке.
* **Современный UI**: Адаптивный стеклянный интерфейс (Glassmorphism) с динамической сменой контента без перезагрузки страницы.

## Технологический стек
* **Frontend**: Three.js, JavaScript (ES6+), CSS3 (Custom Properties & Animations).
* **Backend**: C# (ASP.NET Core), Entity Framework.
* **DevOps & Infrastructure**:
    * **Docker & Docker Compose**: контейнеризация приложения, БД и хранилища.
    * **Nginx**: обратный прокси для обработки трафика (живое демо).
    * **SSL**: автоматическая сертификация через Let's Encrypt.
* **Database & storage**: PostgreSQL + S3-совместимое хранилище ассетов (в dev — SeaweedFS, ADR 0009).

## Структура репозитория

```
├── services/models/    # Models Service (бывш. монолит, ADR 0019): JSON API, S3, owner-check
├── services/auth/      # Auth Service (RS256 + JWKS, ADR 0018)
├── services/gateway/   # Gateway (ASP.NET Core + YARP): единственный публичный вход
├── frontend/           # SPA (React + Vite + Three.js, с Фазы 3)
├── infra/              # Docker Compose (dev-стек)
├── docs/               # документация, ADR (docs/adr/)
├── contracts/          # контракты событий (с Фазы 2)
├── AGENTS.md           # инструкции для ИИ-агентов (не в git, локально)
└── Makefile            # up / down / logs / build / test
```

Весь трафик идёт через Gateway на порту `${WEB_PORT:-8080}` (`127.0.0.1`);
порт сервиса Models наружу не публикуется. Health-эндпоинты Gateway:
`/health/live`, `/health/ready` (готовность = сервис Models доступен).

Целевая архитектура и план миграции на микросервисы описаны в `ARCHITECTURE.md`
и `IMPLEMENTATION_PLAN.md` (удерживаются локально, в git не коммитятся).

## Развертывание (dev)

```bash
git clone https://github.com/kodt2/3DPAINT.git
cd 3DPAINT
cp infra/env/.env.example infra/.env   # при необходимости смените секреты и WEB_PORT
make up   # = docker compose -f infra/compose.yml -f infra/compose.override.yml up -d --build
```

Внимание: Docker Compose v5 читает `.env` из каталога compose-файла
(`infra/`), поэтому файл окружения лежит в `infra/.env` (в git не коммитится).

Приложение: `http://localhost:${WEB_PORT:-8080}` (если порт 8080 занят —
`WEB_PORT=18080` в `infra/.env`).

Полезные команды: `make down`, `make logs`, `make build`, `make e2e`,
проверки — раздел «Проверки» ниже.

**Живая 3D-сцена и форма входа (3c.7b-4 / -4a / -4b, PORT_PLAN P7).** `auth-object.glb`
(209 KB после оптимизации) грузится ленивым чанком ПОСЛЕ первого кадра формы, не
входит ни в `index`, ни в чанк вьюера (`three.js` — общий vendor-чанк для
auth/viewer). Статичный кадр сцены показывается, пока сцена не готова, при
отсутствии WebGL, при потере контекста и когда менеджер качества
(`features/auth/scene/quality.ts`: FPS 40/24, батарея, save-data,
reduced-motion, `document.hidden`, DPR ≤ 2) переводит сцену в `static`;
тумблер «Эффекты» (Авто/Вкл/Выкл; на десктопе — в правом верхнем углу визуальной
колонки, на мобильных — в углу сцены) хранится в localStorage; положение и масштаб
модели воспроизводят legacy-эталон (`docs/screenshots/legacy/legacy-auth-login-1280.png`),
hero-надпись закреплена внизу с отступом 28px; свет дополнен `RoomEnvironment` + PMREM (встроенный, без файлов), форма регистрации показывает локальную оценку силы пароля (минимум 10, как на сервере). E2E: живая сцена
проверяется в Playwright-проекте `chromium-webgl` (SwiftShader) по пикселям,
fallback — в любом проекте; стенд собирается с `VITE_E2E_DIAGNOSTICS=1`
(`infra/compose.e2e.yml`), чтобы спеки видели счётчики рендерера.

**Конвейер обработки (шаги 6.1–6.2, ADR 0023, ADR 0024).** Загрузка асинхронная:
`POST /api/models/{id}/complete` только ставит модель в очередь (`Processing`),
а воркер `processing` (Python 3.12, non-root, `/health` на 8080) читает
`processing.inbox`, **проверяет GLB в отдельном процессе с лимитами памяти и
времени, рендерит превью WebP 512×512 в headless Chromium + three.js (как во
вьюере, Draco/Meshopt локальными декодерами)** и публикует
`ModelProcessed`/`ModelProcessingFailed`; SPA опрашивает список, пока модель в
`Uploaded/Processing`. Внешние URI в glTF запрещены, сеть воркера ограничена
S3 и брокером (`processing-net`, `internal: true`), контейнер — read-only rootfs
с tmpfs. Фейковый режим (`PROCESSING_FAKE=true`) остался только для отладки.
Ассеты three.js/декодеров в образ приносит build-stage из `frontend/package-lock.json`
(`npm ci`; в git их нет — локально копирует `services/processing/scripts/sync-three-assets.mjs`,
расхождение версий ловит `make verify`). Операционные процедуры (очереди, DLQ,
повтор, лимиты, осиротевшие объекты, реплики) — `docs/RUNBOOK.md`; проверки:
`make queues`, `make audit-storage`, `make acceptance`.

Запуск и переменные (полный список — `infra/env/.env.example`):

```bash
docker compose -f infra/compose.yml -f infra/compose.override.yml up -d processing
docker compose -f infra/compose.yml -f infra/compose.override.yml logs -f processing
```

| Переменная | Смысл |
|---|---|
| `PROCESSING_FAKE` | `false` (по умолчанию) — реальный разбор и рендер; `true` — фейковый процессор (отладка) |
| `TEXTURES__MAXUPLOADBYTES` / `TEXTURES__MAXDIMENSION` / `TEXTURES__KEEP` | лимиты Paint (16 МБ, 2048, 20 версий) |
| `MAX_PAINTED_MATERIALS` / `MAX_PAINT_VERSION_BYTES` | Paint 6.5c-3: сколько материалов можно покрасить за одно сохранение (8) и суммарный предел текстур версии (64 МБ) |
| `ATLAS_MAX_SIZE` / `ATLAS_MAX_TRIANGLES` | Временная развёртка (6.5d-4a, ADR 0027): потолок атласа одного материала (2048; Processing берёт наименьшую степень двойки, при которой плотность текселей не хуже исходной) и предел треугольников модели (300 000) — выше `POST /api/models/{id}/atlas` отвечает 409 `atlas_too_large` |
| `ATLAS_TIMEOUT_SECONDS` / `ATLAS_MEMORY_LIMIT_MB` | Тот же шаг, Processing: таймаут запекания (180 с) и лимит адресного пространства дочернего процесса (2048 МБ; numpy резервирует большие маппинги, при 1024 МБ процесс падал с `EAGAIN`) |
| `MAX_PAINT_TARGETS` (Processing) / `UV_TILED_THRESHOLD` / `UV_OVERLAP_THRESHOLD` / `UV_OVERLAP_STRONG_THRESHOLD` / `UV_ANALYSIS_MAX_TRIANGLES` | защита воркера при пересборке (8 целей) и пороги анализа UV (0.05 / 2 / 5) и бюджет треугольников на анализ перекрытия (300 000 на модель — столько, чтобы реальные модели считались точно); `make reanalyze-models` запускает тихий пересчёт UV-флагов (без записи в S3 и смены статуса); `make reanalyze-models-full` — полную пересборку (покрашенные модели пересобираются из последней Applied-версии) |
| `PROCESSING_METRICS_INTERVAL_SECONDS` | период строки `processing_metrics` в логе (60) |
| `PROCESSING_MAX_TASKS` | защитный клапан: завершить воркер после N задач (0 — выключено) |
| `THREE_ASSETS_DIR` | каталог ассетов рендера (`/app/three-assets` в образе) |
| `PROCESSING_TIMEOUT_SECONDS` | жёсткий дедлайн одного прогона воркера (300) |
| `PROCESSING_TASK_TIMEOUT_SECONDS` | дедлайн дочерней задачи (разбор+рендер), убивается с группой процессов (120) |
| `MAX_PROCESSING_BYTES` / `MAX_POLYGONS` / `MAX_VERTICES` | лимиты недоверенного файла (256 МиБ / 2 млн полигонов / 2 млн вершин) |
| `MAX_GLTF_JSON_BYTES`, `MAX_MESHES`, `MAX_MATERIALS`, `MAX_TEXTURES`, `MAX_TEXTURE_BYTES`, `MAX_TEXTURE_DIMENSION`, `MAX_NODE_DEPTH` | структурные лимиты парсера (16 МиБ, 1000, 1000, 256, 32 МиБ, 4096, 128) |
| `PARSER_MEMORY_LIMIT_MB` | `RLIMIT_AS` процесса разбора (512) |
| `ALLOW_COMPRESSED_GLB` / `CHROMIUM_NO_SANDBOX` | поддержка Draco/Meshopt (true) / запуск Chromium без песочницы (true, см. TD-49) |
| `PROCESSING_TIMEOUT_MINUTES` | свип Models: дольше — `Failed(processing_timeout)`, доступен `/retry` (30) |
| `PROCESSING_SWEEP_INTERVAL_SECONDS` | период свипа (300) |
| `PROCESSING_STUCK_TIMEOUT_SECONDS` | после какого времени `Processing` ручной `/retry` разрешён (900) |
| `MODELS_FINALIZE_WITHOUT_PROCESSOR` | TEMP: `true` — синхронный finalize без воркера (только стенд тестов), удаляется в 6.3 |

Ручная проверка конвейера: загрузите `*.glb` через SPA — карточка пройдёт
`Обработка…` → `Готово` с превью; `POST /api/models/{id}/retry` повторяет
`Failed`-модель (неретраибельные причины → 409 с `failureCode`).

**События и брокер (Фаза 6, шаг 6.0, ADR 0023).** RabbitMQ (`vhost 3dpaint`)
поднимается вместе со стеком: AMQP-порты наружу не публикуются, management UI —
только в dev-профиле и только на loopback (`RABBITMQ_MGMT_PORT`); в prod-профиле
портов нет (`make check-prod`). Сервисные пользователи (`models`, `processing`)
имеют наименьшие права (только свои очереди/обменники), пароли — из `infra/.env`
(образец: `infra/env/.env.example`); определения рендерятся one-shot сервисом
`rabbitmq-defs` из `infra/rabbitmq/definitions.template.json`, значения — из env
(секретов в репозитории нет). Контракты событий — источник истины:
`contracts/events/*.schema.json` (JSON Schema) + примеры; C#-модели —
`contracts/dotnet` (`ThreePaint.Contracts.Events`). Топология, права,
retry/DLQ-политика и семантика `/health/ready` (JWKS получен хотя бы раз +
апстримы отвечают) — **ADR 0023**.

## Проверки (`make verify*`)

Компактный вывод: на stdout — только блоки упавших шагов, таблица «этап → секунды»
и итог `PASS`/`FAIL`; полный лог — `.tmp/verify-<mode>.log`, таблица таймингов —
`.tmp/verify-timing.txt` (копия в `.tmp/verify-timing-<mode>.txt`), характеристики
хоста, на котором шёл замер (nproc, loadavg, память, storage driver), —
`.tmp/verify-host.txt`.

### Какую цель когда запускать

| Цель | Когда | Что делает | Время (16 CPU, тёплый кэш) |
|---|---|---|---|
| `make verify-changed` | в процессе работы, перед коммитом | только группы, которые задевает дифф (`frontend/**`, `services/**`, `contracts/**`, `infra/**`/`scripts/**`/`Makefile` → всё), плюс e2e-smoke (`@smoke`); `docs/**` → только проверка чистоты дерева | ~2–3 мин |
| `make verify` | перед PR/пушем | frontend (lint/tsc/vitest/build/gen:api + аудиты) + processing (ruff/pytest) + .NET-тесты (Models/Gateway) + чистота дерева | ~2 мин |
| `make verify-full` | **обязательно перед слиянием в main** | `verify` + Auth-тесты + e2e на http (полный набор) + e2e на https (`@https`-поднабор) + `check-prod` | ~14 мин |

`verify-changed` — **промежуточная** проверка: выбор групп идёт по путям, поэтому
она не заменяет `verify-full`. Слияние в main требует полного прогона.

### Что именно проверяется на http и на https

* **http-стенд (`make e2e`)** — полный набор Playwright (149 тестов, 30 спеков):
  вся UI/логика, axe-доступность, viewport-overflow (в двух проектах — с
  классическими скроллбарами и без), нативные контролы, скриншот-эталоны
  раскладки, async-конвейер обработки, presigned-загрузка, рисование.
* **https-стенд (`make e2e-https`)** — только `@https`-поднабор (7 тестов): то,
  что принципиально зависит от TLS/порта/Caddy: цикл вход-выход-вход через edge
  (cookie/refresh), браузерный `PUT` на https-эндпоинт S3 (CORS/Origin под
  `PUBLIC_ORIGIN=https://localhost:<порт>`), вьюер по TLS (Draco-декодеры с
  origin сайта, отсутствие mixed content), рисование + сохранение + скачивание
  пересобранного GLB, редирект `/` с сохранением origin и нестандартного порта,
  отсутствие HSTS в режиме `lan`. Остальные тесты от протокола не зависят и
  остаются на http-стенде (см. таблицу покрытия в отчёте шага).
  `E2E_HTTPS_GREP=` (пусто) заставляет прогнать на https весь набор.

### Как устроен прогон

* **Фаза 1 — параллельно**: контейнеры Models/Auth для `gen:api:check`, фронтенд
  (npm/tsc/vitest/build/аудиты), Python-suite и .NET-стенды (`make test`,
  `make test-auth`). Группы используют разные compose-проекты и не пересекаются.
* **Фаза 2 — только стенды, последовательно**: по TD-52 рядом с e2e-стендом не
  должно быть второго стека, поэтому dev-стек на время фазы останавливается и
  восстанавливается после. http- и https-стенды идут **последовательно**:
  замерено, что при одновременном прогоне двух Playwright-наборов loadavg растёт
  втрое, а время — вдвое (общий CPU: SwiftShader-рендерер воркера + Chromium), и
  воркер `processing` — единственный потребитель очереди.
* **Playwright: 2 воркера.** Больше — хуже: с `E2E_WORKERS=4` прогон занял 12+
  минут вместо 9.5 и дал падения по таймаутам (та же причина). Переопределить
  можно `E2E_WORKERS=<n> make e2e` на выделенной машине.
* **NuGet-кэш общий** для всех .NET-стендов (`models-test-nuget-cache`, том
  external — `down -v` его больше не удаляет, TD-51), поэтому сборки в стендах
  идут без сети и заметно быстрее.

### Кэш по хешу дерева

Успешный прогон `fast`/`full`/`changed` запоминает хеш проверенного содержимого
(git tree, для грязного дерева — хеш `HEAD^{tree}` + `git status` + diff) в
`.tmp/verify-cache/<mode>-<key>`. Повторный запуск на том же содержимом печатает
`PASS verify-<mode> (cached, tree <key>)` и ничего не запускает.

```bash
make verify-full VERIFY_ARGS=--no-cache   # или VERIFY_NO_CACHE=1 — прогнать по-настоящему
rm -rf .tmp/verify-cache                  # сбросить кэш целиком
```

Перед слиянием в main — прогон без кэша (кэш доказывает только «это содержимое
уже проходило», а не «окружение прежнее»).

### Флаги

| Переменная | Смысл |
|---|---|
| `VERIFY_SKIP_DOTNET=1` | выбросить .NET-шаги (только локальная работа над фронтендом, TD-51); в отчётах такие прогоны помечаются явно |
| `VERIFY_BUILD_NO_CACHE=1` | собрать образы стендов с `--no-cache` (холодный замер) |
| `VERIFY_BASE=<ref>` | база для `verify-changed` (по умолчанию `origin/main`, иначе `main`) |
| `E2E_WORKERS=<n>` | число воркеров Playwright (по умолчанию 2) |
| `E2E_ARGS='<args>'` | доп. аргументы Playwright для отладки: `E2E_ARGS='e2e/upload.spec.ts -g "uploads a valid GLB"' make e2e` |

### Параллельная работа на одном хосте (второй worktree)

Все стенды параметризованы, поэтому второй checkout может проверяться рядом с
первым: `COMPOSE_PROJECT` (dev-стек), `E2E_PROJECT`/`E2E_HTTPS_PROJECT`/
`E2E_SHORT_PROJECT`, `AUTH_TEST_PROJECT`/`MODELS_TEST_PROJECT`, `E2E_SUBNET`/
`E2E_HTTPS_SUBNET`/`E2E_SHORT_SUBNET` и все порты стендов (`E2E_*_PORT`),
подсеть dev-стека — в `infra/.env` (`APP_NETWORK_SUBNET`). Дефолты не меняются:
без переменных поведение прежнее.

### Бэкапы данных (шаг 4.3c.2b, ADR 0018 §17)

Перед разрушительной зачисткой (удаление legacy-таблиц `Users`/`Persons`
и сиротских файлов) были сделаны два проверенных `pg_dump`-бэкапа
**вне репозитория**, в `~/backups/3dpaint/` (каталоги `20261128-161732`
— #1 и `20261128-202108` — #2; в каждом — дампы обеих БД, `manifest.txt`
с sha256 и копии всех удалённых S3-объектов).

**Решение человека: хранить оба бэкапа 30 дней после шага 4.3c.2b
(до ~2026-12-28), затем можно удалить.** Автотирания нет — удаление
ручное, по этой заметке. Rollback-команды — ADR 0018 §17.

## SPA (frontend, с подшага 3a)

Каркас SPA живёт в `frontend/` (React 19 + Vite 7 + TS strict). В dev-стэке он
сервис `frontend` (nginx: SPA-fallback + immutable-кэш `/assets/`), а Gateway
маршрутизирует (ADR 0011):

| Путь | Куда |
|---|---|
| `/api/**` | Models (JSON API) |
| `/assets/**` | frontend (hashed-ассеты сборки) |
| `/spa/**` | frontend (префикс снимается, SPA-fallback) |
| `/` (GET/HEAD) | 302 → `/spa/` |
| `/Home/**`, `/Account/**` (GET/HEAD) | 302 → `/spa/` (старые Razor-страницы, шаг 3d.2) |
| всё остальное | 404 от Gateway (без catch-all, шаг 3d.2) |

SPA доступен по `http://localhost:${WEB_PORT}/spa/`: `/spa/login`,
`/spa/register`, защищённый `/spa/library` (с шага 3c.2: список моделей,
presigned-превью, пагинация, удаление с подтверждением; с шага 3c.4:
экран загрузки) и `/spa/models/:id` — 3D-вьюер (с шага 3c.3).
Режим рисования (6.5a + 6.5c-2, ADR 0010 §8 и поправка 6.5c-2): кнопка
«Рисовать» во вьюере. Сцена занимает всю область, панель кисти — колонка
280–320px справа (сворачивается в рейл 72px, `⟨`/`⟩` в её шапке); на экранах
≤768px — нижняя шторка под сценой с переключателем «Кисть/Камера» и
раскрытием настроек. Порядок действий: инструмент → «Ластик/Отменить/
Повторить» (Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y) → «Сохранить» → статусы («Есть
несохранённые изменения») → настройки кисти → история версий. Версия на время
рисования зафиксирована («Редактируется: версия N (последняя)», селектор
отключён). Над моделью — кольцо-курсор по размеру кисти.
Все нативные контролы (списки, ползунки, поля даты, скроллбары) берут цвета из
токенов `--field-*` и `color-scheme: dark` — один слой в `frontend/src/index.css`
(«native form controls», TD-62); инвентаризация — `cd frontend && npm run
audit:controls` (падает, если у найденного контрола нет правила), контраст на
реальных экранах — `e2e/native-controls.spec.ts`.

Razor-интерфейс удалён (шаг 3d.2): корень `/` и старые пути `/Home/**`,
`/Account/**` редиректят на `/spa/` (302); неизвестные пути — 404 от
Gateway (catch-all на Models убран).

**Дизайн-система (с шага 3c.6, ADR 0022).** Тёмная glassmorphism-тема
(фон `#0D0D12`, primary `#8A2BE2`, secondary `#00F0FF`, blur панелей 24 px,
без переключателя темы), self-hosted шрифт Inter (`@fontsource`,
подмножества `latin` + `cyrillic`, `font-display: swap`, без внешних
доменов; Montserrat удалён в 3c.7b-1, решение Q3), hex-паттерн фона на
`body::before`, видимый `:focus-visible`, тач-мишени ≥ 44 px на
`pointer: coarse` (проверка на мобильном 390 px в e2e). Единственный
источник значений — **`frontend/src/styles/tokens.css`** (CSS-переменные:
палитра с задокументированным контрастом WCAG AA, включая семантические
`--success`/`--warning`/`--danger`, типографика, радиусы, тени, blur,
focus-кольцо); `frontend/src/index.css` собирает тему из этих токенов, а в
компонентах цвета не пишутся. Чтобы поменять палитру/типографику — правьте
`tokens.css`. E2E-аудит доступности — `frontend/e2e/design-a11y.spec.ts`
(axe, WCAG 2.0/2.1 A+AA, Tab-ордер, focus-кольцо, мобильные тач-мишени);
референсные скриншоты темы и состояний (login/register/library/upload/
viewer/ошибки/«Модель не найдена»/SPA 404, 1280×800 и 390×844) —
`docs/screenshots/3c6-*.png`, `docs/screenshots/3c7b2-*.png`,
`docs/screenshots/3c7b2a-*.png` и архивные «до»-кадры
`docs/screenshots/3c7b2b-before-*.png` (генерируются
`frontend/e2e/design-screenshots.spec.ts` и
`frontend/e2e/design-screenshots-3c7b2a.spec.ts`). Страж от переполнения
viewport (скроллбары без содержимого) —
`frontend/e2e/viewport-overflow.spec.ts`; снимает кадры и проверяет
overflow в том числе в проекте `chromium-classic-scrollbars` (headless-
Chromium по умолчанию запускается с `--hide-scrollbars` и скроллбары
прячет — без классического проекта баг в e2e невидим). Страж от «шва»
на границе 60% auth-экрана (лампы на полновьюпортном слое `.auth-lamps`,
a не в обрезаемой панели; blur тени карточки ≤70px / ≤78px на hover) —
`frontend/e2e/auth-seam.spec.ts`.

**Каркас библиотеки (с шага 3c.7b-2, ADR 0022 «Поправка 3c.7b-2»).**
Глобальные токены переведены на значения legacy-дизайна («ТЗ → старый»,
`docs/design/PORT_PLAN.md`), совпавшие `--auth-*` токены 3c.7b-1 слиты в
глобальные. Экран библиотеки: слева glass-sidebar (профиль: имя/логин/
инициалы-аватар, навигация «Библиотека», «Выйти»), на ≤768px —
slide-in-drawer (hamburger, focus trap, Esc, возврат фокуса, `inert` на
контенте). Карточки моделей: превью в фиксированном слоте 16:10 (skeleton
пока грузится, SVG-placeholder в стиле legacy при отсутствии/ошибке —
слот готов к превью Фазы 6), имя с truncation, размер/дата, бейджи всех 5
статусов, «Открыть 3D»/«Удалить» (инлайн-подтверждение). Бюджет blur:
на экране библиотеки ровно 2 статических `backdrop-filter`-слоя (sidebar и
upload-панель). Сравнение old / 3c.6 / new — `docs/design/compare.html`

**SPA 404 (с шага 3c.6, ADR 0022).** Незаписанная SPA-ссылка больше не
тихо редиректит на index: catch-all роут рендерит экран «Страница не
найдена» (гласс-карточка, код 404, ссылка «На главную»). Голый `/`
по-прежнему идёт через IndexRedirect (login/library по сессии).

**Библиотека (с шага 3c.2, ADR 0013).** SPA ходит в новый JSON-эндпоинт
сервиса Models `/api/models` (`GET` список с `page`/`pageSize` 1..100, `GET`/{id}
деталь с presigned-ссылками, `DELETE`/{id} — запись + S3-объекты, повторный
`DELETE` идемпотентен). Владелец проверяется в самом SQL
(`id = @id AND user_id = @userId`): чужой `id` — обычный `404`. DTO не
несут внутренних хостов, S3-ключей как отдельных полей и данных владельца.
Маршрут совпадает с целевым API из ARCHITECTURE.md §7.2 — в Фазе 5 меняется
только бэкенд. Старые Razor-эндпоинты `/api/files/**` не тронуты.

**3D-вьюер (с шага 3c.3, ADR 0014; сжатие — шаг 3c.5).**
`/spa/models/:id` — просмотр GLB: Three.js 0.187 + @react-three/fiber
(ленивый чанк, three.js не грузится на login/library). GLB скачивается из
S3 по presigned URL с прогрессом; внешние URI внутри недоверенного файла
блокируются (доверенный `LoadingManager`: только `blob:`/`data:` и
локальные ассеты декодеров), истёкший URL — один повтор со свежей
ссылкой, потеря WebGL-контекста — оверлей с перезагрузкой сцены.
Файлы, не являющиеся GLB (`.stl`, `.obj`, `.step`, `.stp`), показывают
уведомление и ссылку «Скачать».

Сжатые форматы декодируются **локальными** копиями декодеров из
`node_modules/three` (без CDN): Draco, Meshopt, KTX2/BasisU. Ассеты
копирует `scripts/sync-decoders.mjs` в `public/assets/decoders/three-<версия>/`
(hooks `predev`/`prebuild`); чанк декодеров грузится лениво — только когда
файл их требует. `extensionsRequired` с неподдерживаемым three r187
расширением → файл отклоняется до парсинга с именем расширения в
сообщении; сбой декодирования и таймаут (60 с) — отдельные сообщения.
Диагностика файла: `npm run inspect:glb <файл.glb>` (в `frontend/`).

Диагностика кисти (шаг 6.5c-3c): откройте вьюер с `?paintDebug=1` (или
`localStorage.paintDebug = '1'`), нарисуйте штрих и нажмите «Скопировать
диагностику последнего штриха» в панели рисования. Запись проигрывается без
браузера:

```bash
cd frontend
npm run replay:stroke -- /путь/к/stroke.json --png .tmp/replay
```

Сферический отпечаток (вариант B, по умолчанию) можно временно вернуть к
UV-диску: `?paintShape=disc`.

Задержка кисти (шаг 6.5e): с `?paintDebug=1` пишутся этапы `handler / raycast /
shapecast / rasterise / engine / flush / upload / react`, интервал кадра,
draw calls и сквозная задержка `pointermove → кадр`; снимок доступен как
`window.__paintPerf.snapshot()`. Скрипт замеров на поднятом стенде:

```bash
cd frontend
npm run bench:brush                    # куб / Марио / Паук, таблица + порог 2× от базлайна
BENCH_ONLY=spiderman npm run bench:brush
BENCH_DSF=0.5 npm run bench:brush      # диагностика: упёрлись в пиксели или в геометрию
```

`?paintFullUpload=1` — аварийный путь «заливать всю текстуру на каждый
отпечаток» (так работало до 6.5e); им пользуется тест эквивалентности
`e2e/paint-upload.spec.ts`.

Профиль кисти для больших размеров (шаг 6.5f): с `?paintDebug=1` в панели
появляется «Профиль кисти» — p50/p95 по этапам за последние 100 отпечатков,
fps, радиус, тексели/треугольники на отпечаток, dirty-rect, и кнопка
«Скопировать профиль» (JSON: userAgent, DPR, строка GPU, размер холста, id
модели и число треугольников — только числа, без изображений и имён файлов).

```bash
cd frontend
BENCH_RADII=16,32,64,128,256 npm run bench:brush   # зависимость от радиуса
BENCH_GPU=1 npm run bench:brush                    # тот же стенд через ?paintGpu=1
BENCH_DSF=0.5 npm run bench:brush                  # упёрлись в пиксели или в геометрию
```

`?paintGpu=1` — **прототип** GPU-отпечатка (вариант C, ADR 0010 поправка 6.5f):
кандидатные треугольники растеризуются в UV-маску на GPU, штрих композитится раз
в кадр, в конце штриха один `readPixels` в CPU-буфер (сохранение, Undo, PNG
работают как раньше). Не по умолчанию: у GPU-текстуры нет мипов, покрытие
8-битное, нужен WebGL2 (TD-82).

**Загрузка моделей (шаги 3c.4/5.3/3c.7b-3, ADR 0015/0021/0022).**
`/spa/library` — загрузка в **drawer'е**: `POST /api/models` → прямой PUT
браузера в S3 (прогресс через XHR `upload.onprogress`) →
`POST /api/models/{id}/complete`. Drawer открывается кнопкой «Загрузить»
(sidebar на desktop; кнопка в мобильной шапке ≤768px): desktop — колонка
420px справа, мобильный — bottom-sheet. Очередь — до 2 файлов одновременно —
и **живёт на уровне страницы**: закрытие (Esc, backdrop, кнопка) не прерывает
идущие загрузки, счётчик активных — бейджем у триггера. Внутри — drop-zone с
кнопкой «Выбрать файл» (клавиатура) и глобальный оверлей при перетаскивании
файлов в любое место окна (только если в `dataTransfer.types` есть `Files`).
Стадии: «Подготовка» → «Загрузка
NN%» → «Проверка» → «Готово»/ошибка («Обработка» добавится в Фазе 6);
«Отменить»/«Повторить» у каждого файла, у готового — «Открыть».
Клиентские проверки (расширение, размер, пустой файл) идут **до**
create, значения — из публичного `GET /api/config` (не хардкод); сервер
повторно проверяет на create (400) и на complete (422: не GLB, размер
больше заявленного/лимитного — модель `Failed`, объект удалён).
Лимит размера файла — `MAX_UPLOAD_BYTES` (дефолт 100 MiB): Models
проверяет его на create (`400 ProblemDetails`) и на complete (фактический
размер объекта > лимита — `422`, модель `Failed`, объект удалён); файл
не проходит через сервисы (браузер кладёт его в S3 напрямую), поэтому это
**не** body-лимит — тела API-запросов ограничены фиксированными 1 МБ как
в Gateway, так и в Models (ADR 0021 §11, с шага 5.5). Отмена после
create сразу удаляет Pending-запись (best-effort
`DELETE /api/models/{id}`); Pending-строка скрыта из списка библиотеки,
пока идёт загрузка. (V1-multipart-эндпоинт `POST /api/files/upload`
удалён в шаге 5.5.) Список форматов SPA пока только GLB (вьюер понимает только GLB,
ADR 0014) — расширение списка делается осознанно, вместе с поддержкой
вьюера/обработки.

Режим HMR для работы над фронтендом (опционально):

```bash
make up-dev   # поднимает профиль `dev`: Vite-сервер на 127.0.0.1:5173, Gateway шлёт /spa/** на него
```

В dev-режиме можно работать и напрямую через Vite:
`http://localhost:5173/spa/` (`/api` Vite проксирует в Gateway). Для этого
`make up-dev` (через `infra/compose.dev.yml`) добавляет origin Vite
`http://localhost:5173` в разрешённые для CSRF-проверки Gateway; в
production-стек этот origin не попадает (ADR 0011 §6.1). Vite-контейнер
работает под пользователем хоста (`UID`/`GID`), а `node_modules` живёт в
именованном томе — в `frontend/` не остаётся root-файлов.

Тесты фронтенда: `npm run lint`, `npm test` (Vitest), `npm run build`,
E2E — **`make e2e`** (Playwright, ходит **через Gateway** отдельного
tестового стенда: свой compose-проект `3dpaint-e2e`, свой порт
`E2E_PORT`, по умолчанию 18090, и временный лимит входа
`RATE_LIMIT_REQUESTS_PER_MINUTE=100`). Основной стек и production-дефолты
не трогаются, а по завершении стенд гасится вместе со своими данными —
прогоны можно повторять, не упираясь в лимит. Если порты заняты:
`make e2e E2E_PORT=18190 E2E_S3_PORT=19100 E2E_FILER_PORT=18898` Ручной прогон против уже
поднятого стека: `cd frontend && E2E_BASE_URL=http://localhost:${WEB_PORT} npx playwright test`
(лимит входа 10/60 с может сработать при повторных прогонах).

**`make screenshots`** — тот же одноразовый стенд, но гоняет только
`design-screenshots.spec.ts` и `design-screenshots-3c7b2a.spec.ts` (плюс
пропускает кадры 3c7b2a в неклассическом проекте) и
**перегенерирует канонические скриншоты** `docs/screenshots/3c6-*.png`,
`3c7b2-*.png`, `3c7b2a-*.png` (единственная команда, которой разрешено в
них писать). Обычный `make e2e` скриншоты не трогает — после прогона
`git status` остаётся чистым.

**`make e2e-short`** (шаг 4.3b) — отдельный одноразовый стенд с токенами
доступа **5 секунд** (`AUTH_JWT_EXPIRY_SECONDS=5`) и нулевым clock skew
(`JWT_CLOCK_SKEW_SECONDS=0`): гоняет только `short-token.spec.ts`, где
истёкший токен прозрачно обновляется через `POST /api/auth/refresh` без
редиректа на логин.

**Rate limiting аутентификации (с шага 3c.1a, ADR 0011 §6.2).** Gateway
ограничивает `POST /api/auth/login` и `POST /api/auth/register`: по
умолчанию **10 запросов на 60 секунд на клиента**, при превышении — `429`
(ProblemDetails + `Retry-After`). С шага 4.3b в тот же слайдинг-окно
попало `POST /api/auth/refresh` — но со **своим** более высоким лимитом
(`RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE`, дефолт **30/60 с** на
клиента): SPA шлёт refresh автоматически при каждом истечении токена
доступа. Окно и ключ клиента общие: `RATE_LIMIT_WINDOW_SECONDS`, IP
прямого соединения, `X-Forwarded-For` учитывается только от доверенного
прокси (`KNOWN_PROXIES` / `KNOWN_NETWORKS`, по умолчанию пусты).
production-дефолты намеренно консервативны (повторные E2E-прогоны идут
через тестовые стенды с временным лимитом 100/мин).

**JWT-валидация на Gateway (с шага 5.4, ADR 0011 §7, TD-31 закрыт).**
Gateway проверяет access-токен до проксирования: cookie `jwt` (приоритет)
**или** `Authorization: Bearer`; RS256 по JWKS Auth (`kid`, issuer,
audience, expiry — те же параметры, что у сервиса Models, `ClockSkew` из
`JWT_CLOCK_SKEW_SECONDS`). Публичны без токена только `/api/auth/login`,
`/api/auth/register`, `/api/auth/refresh`, `/api/auth/logout`,
`/api/config` и `/api/health` (явный allowlist, default-protected);
всё остальное `/api/**` без валидного токена — `401` ProblemDetails
(та же форма, что у сервисов — SPA refresh-логика через Gateway
работает). JWKS грузится лениво: Gateway стартует и отвечает на health
даже при недоступном Auth; сбой JWKS — `401`, а не `500`.
Клиентские `X-User-*`/`X-Forwarded-User`-заголовки Gateway удаляет на
всех `/api/**`. Сервисы продолжают валидировать токен сами
(defense in depth). Конфиг: `GATEWAY_JWKS_URL`,
`GATEWAY_JWKS_REQUIRE_HTTPS`, `GATEWAY_JWKS_REFRESH_THROTTLE_SECONDS`
(+ существующие `AUTH_JWT_ISSUER`/`AUTH_JWT_AUDIENCE`).

Типы API-клиента генерируются из **двух** OpenAPI-документов (`npm run gen:api`
в `frontend/`, требует работающий dev-стэк `make up`): `/api/auth/**` и
`/api/me` — из Auth, остальное — из сервиса Models; скрипт
`frontend/scripts/gen-api.mjs` склеивает документ и вызывает
`openapi-typescript`. Gateway `/swagger` не маршрутизирует (3d.2), поэтому в
dev оба документа доступны по loopback-портам из `infra/compose.override.yml`
(`AUTH_DEV_PORT`/`WEB_DEV_PORT`, дефолты 18096/18097). `npm run gen:api:check`
— сравнение регенерации с закоммиченным `src/api/schema.ts` (CI-гигиена).
Upload-эндпоинт в документе пока не описан — TD-22.

## Публичный S3 (presigned-ссылки и браузерная загрузка)

Приложение отдаёт presigned-ссылки на S3-хранилище, а браузер по ним скачивает
файлы и (в будущем SPA) загружает напрямую. Поэтому S3 должен быть доступен из
браузера — на отдельном **публичном** эндпоинте, а не по внутреннему адресу
контейнера (`storage:9000`).

### Как это устроено (шаг 3.0, закрытие TD-3)

* Монолит держит **два клиента S3** (S3 API, реализация-независимые настройки):
  * внутренний — `MINIO_ENDPOINT` (`http://storage:9000`): все операции с данными;
  * публичный — `PUBLIC_S3_ENDPOINT`: только для **подписи** presigned URL.
* Dev (`infra/compose.yml`): S3 публикуется на `127.0.0.1:${S3_PUBLIC_PORT:-9000}`,
  `PUBLIC_S3_ENDPOINT=http://localhost:9000`, CORS — флаг SeaweedFS
  `-s3.allowedOrigins=${S3_CORS_ORIGINS}` (точные origin, без `*`).
  Это **только для разработки**: на хосте S3 доступен с root-ключами.

### Настройка сервера (prod-паттерн)

1. Выделите публичный адрес для S3: отдельный хост или **поддомен**
   (например `s3.3dpaint.tw1.su`) с реверс-прокси на S3-порт (nginx/Caddy),
   TLS (Let's Encrypt). Ссылки подписываются с этим Host — он должен совпадать
   с тем, по которому браузер реально обращается.
2. `PUBLIC_S3_ENDPOINT=https://s3.ваш-домен` — точный публичный адрес.
3. `S3_CORS_ORIGINS` — точные origin фронтенда (например
   `https://3dpaint.tw1.su`); в SeaweedFS — тот же список в
   `-s3.allowedOrigins` (у MinIO — policy-конфигурация CORS).
4. Внутренний эндпоинт (`MINIO_ENDPOINT`) остаётся адресом внутри сети
   (поддомен наружу не ведём).

Новые сервисы (Model Service, Фаза 5) используют тот же паттерн: внутренние
операции — по внутреннему эндпоинту, presigned — по публичному.

### Presigned-загрузка (шаги 5.2–5.3, ADR 0021)

`POST /api/models` возвращает подписанный PUT-URL (S3), браузер грузит файл
напрямую в хранилище, `POST /api/models/{id}/complete` завершает загрузку
(проверка размера и GLB-заголовка, переход в `Ready`). Переменные (дефолты —
в `infra/env/.env.example`):

* `MODELS_UPLOAD_URL_EXPIRY_MINUTES` — срок жизни PUT-URL (дефолт 15);
* `MODELS_PENDING_QUOTA` — мягкий лимит одновременных `Pending`-моделей на
  пользователя (дефолт 20, превышение → `429`);
* `MODELS_PENDING_EXPIRY_HOURS` — возраст `Pending`-моделей, после которого
  фоновая очистка удаляет объект (если есть) и запись (дефолт 6).

Важно: SeaweedFS 4.54 не умеет ограничивать размер presigned PUT (проверено,
ADR 0021 §4), поэтому реальный размер проверяется в `complete`, а не в момент
загрузки. Ограничение по размеру при создании (400) и очистка брошенных
загрузок — компенсация этого окна.

## Деплой на сервер (production-паттерн)

Стэк поднимается тем же `make up`, но **с server-конфигурацией** в
`infra/.env` (локальный `infra/.env` из dev-машины на сервер **не копировать**
— в нём `ASPNETCORE_ENVIRONMENT=Development`, и тогда в проде будет доступен
Swagger UI и включён dev-профиль OpenAPI):

| Переменная | Значение на сервере | Зачем |
|---|---|---|
| `ASPNETCORE_ENVIRONMENT` | `Production` | OpenAPI `/swagger` → `404`, без dev-диагностики |
| `PUBLIC_ORIGIN` | `https://<домен>` (тот же, под которым открыт сайт) | CSRF-проверка мутаций `/api/**` в Gateway (ADR 0011 §6); по умолчанию (`пусто`) разрешён только `http://localhost:{WEB_PORT}` — из браузера по домену мутации получат `403` |
| `S3_CORS_ORIGINS` | тот же origin, что в `PUBLIC_ORIGIN` | браузерные загрузки/скачивания через presigned URL (раздел «Публичный S3») |
| `MAX_UPLOAD_BYTES` | байты (дефолт `104857600` = 100 MiB) | лимит **размера файла** в presigned-загрузке: Models проверяет `sizeBytes` на create (`400`) и фактический размер объекта на complete (`422`); с шага 5.5 это не body-лимит — тела API ограничены фиксированными 1 МБ в Gateway и Models (ADR 0021 §11); значение отдаётся SPA в `GET /api/config` |
| `WEB_PORT` | публичный порт Gateway (обычно `80` за TLS-прокси) | дефолтный origin и порты compose |
| `KNOWN_PROXIES` | адрес reverse-прокси перед Gateway (IP, или CIDR в `KNOWN_NETWORKS`) | rate limiting входа: `X-Forwarded-For` доверяется только от него (ADR 0011 §6.2); без этого все пользователи делят один бакет по IP прокси |
| секреты (`DB_PASSWORD`, `AUTH_DB_PASSWORD`, `MINIO_ROOT_PASSWORD`) | настоящие, не dev-значения из `.env.example` | — |
| `JWT_CLOCK_SKEW_SECONDS` | пусто (дефолт 30) или секунды | допуск расхождений часов при валидации RS256-токенов Auth Gateway (с 5.4) и сервисом Models (с 4.3c.1; `JWT_SECRET`/`JWT_ISSUER`/`JWT_AUDIENCE` удалены — ADR 0018 §15) |
| `GATEWAY_JWKS_URL`, `GATEWAY_JWKS_REQUIRE_HTTPS`, `GATEWAY_JWKS_REFRESH_THROTTLE_SECONDS` | дефолт: `http://auth:8080/.well-known/jwks.json` / `false` / 30 с | JWT-валидация Gateway (5.4, ADR 0011 §7): URL JWKS Auth (внутренняя сеть compose — http), https-требование для URL, троттлинг повторного fetch при неизвестном `kid` |

Важные детали:

* TLS режет внешний reverse proxy (nginx/Caddy), он обязан передавать
  `X-Forwarded-Proto: https` — cookie `jwt` ставится с флагом `Secure`,
  без https-контекста браузер его не сохранит (`UseForwardedHeaders` в
  Gateway подключён).
* `infra/compose.dev.yml` и `make up-dev` на сервере **не использовать**
  (dev-оверлей расширяет разрешённые origins Vite-сервером).
* Проверка после деплоя: `curl -H 'Origin: https://<домен>' -X POST
  https://<домен>/api/auth/login ...` → не `403`; `https://<домен>/swagger` →
  `404`.

## Доступ по сети: HTTPS-контур Caddy (шаг H, ADR 0016)

Для LAN и production у стэка есть TLS-контур **Caddy**
(образ `caddy:2.11.9-alpine`, тег закреплён). Наружу публикуются **только
порты Caddy** на адресе `BIND_ADDR` (дефолт `127.0.0.1`); Gateway и S3
остаются loopback-only и из сети не видны.

```bash
make up-https    # стэк + Caddy (профиль https), по умолчанию для localhost
make down-https  # остановить (профиль обязателен, иначе Caddy не в конфиге)
```

Порты хоста (контейнерные фиксированы: 80/443/9443): `HTTP_PORT` (80 —
ACME/редирект, prod), `HTTPS_PORT` (443 — сайт), `S3_HTTPS_PORT` (9443 — S3
в lan-режиме; в prod S3 тоже на 443, роутинг по SNI).

Для LAN-доступа клиентов:

```bash
BIND_ADDR=0.0.0.0 MAIN_HOST=<имя-машины> PUBLIC_ORIGIN=https://<имя-машины>:8443 \
  HTTPS_PORT=8443 make up-https
```

Внутренний сертификат покрывает только хост `MAIN_HOST` (SNI): `PUBLIC_ORIGIN`
и `S3_CORS_ORIGINS` задавайте под тот же хост (порты в URL допустимы).

### Режимы TLS (`TLS_MODE`)

| Режим | Сертификат | HSTS | Когда |
|---|---|---|---|
| `lan` (дефолт) | внутренний CA Caddy (`tls internal`) | **выключен** | локальная сеть: клиенты один раз ставят корневой сертификат |
| `prod` | Let's Encrypt (обязателен `ACME_EMAIL`) | **включён** | production: публичный домен, Caddy достижим на `:80`/`:443` |

### Установка корневого сертификата (LAN)

Корневой сертификат — в контейнере
`caddy:/data/caddy/pki/authorities/local/root.crt`; он стабилен между
пересозданиями контейнера (том `caddydata`). Копия:

```bash
docker compose -f infra/compose.yml -f infra/compose.override.yml \
  -f infra/compose.https.yml --profile https \
  cp caddy:/data/caddy/pki/authorities/local/root.crt 3dpaint-caddy-root.crt
```

- **Linux (Debian/Ubuntu):** `sudo cp 3dpaint-caddy-root.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates` (имя файла обязательно оканчивается `.crt` — так браузеры и принимают корень);
- **macOS:** открыть `.crt`, перетащить сертификат в «Ключи» и поставить доверие «Всегда доверять»;
- **Windows:** импорт в «Достоверные корневые центра сертификации» (`certlm.msc`);
- **Android:** Настройки → Безопасность → Установить сертификаты → «CA»; на **iOS** — профиль конфигурации (Настройки → Ограничения → Профиль).

### Production

`TLS_MODE=prod` + `ACME_EMAIL`, `PUBLIC_ORIGIN=https://домен`,
`PUBLIC_S3_ENDPOINT=https://s3.домен` (Let's Encrypt не выдаёт сертификаты
на IP), `BIND_ADDR` — адрес, видимый из интернета, порты 80/443 открыты.
Остальное — раздел «Деплой на сервер (production-паттерн)»:
`ASPNETCORE_ENVIRONMENT=Production`, `S3_CORS_ORIGINS`, секреты.
`KNOWN_PROXIES` в `make up-https` уже задан compose (фиксированный IP Caddy
`172.28.0.10`) — XFF доверяется только от него (ADR 0016 §3).

### E2E по HTTPS

`make e2e-https` — одноразовый стенд: полный Playwright-прогон **через Caddy**
(внутренний CA; Chromium доверяет CA через SPKI-список, Node — через
`NODE_EXTRA_CA_CERTS`; в системный trust-store хоста ничего не ставится).
Проверяет, в частности: Draco-модель открывается по HTTPS, декодеры идут с
origin сайта, presigned S3 — только `https://`, mixed-content/CORS-ошибок нет,
HSTS в lan-режиме отсутствует. Plain `make e2e` (HTTP) не меняется.

Внимание (TD-38): rate-limit-счётчики Gateway — in-memory (TD-25), повторный
прогон **на том же стенде** (без `make e2e-https` заново, то есть без
перезапуска Gateway) может попасть на 429 — перезапускайте Gateway
(`make e2e-https` поднимает свежий стенд сама). На https-стенде лимиты
подняты до 1000/мин, а expect-таймаут Playwright — 15 c
(`E2E_EXPECT_TIMEOUT_MS`), чтобы редирект-цепочки через Caddy/TLS не
упирались в дефолтные 5 c под нагрузкой хоста. Если сразу после
`make e2e-https` повторный запуск падает с `Pool overlaps ... address
space` — это Docker-демон ещё держит IPAM-пул удалённой сети: подождите
несколько минут и повторите (перезапуск демона не нужен).
