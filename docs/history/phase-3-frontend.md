# Фаза 3: frontend (SPA, экраны, TLS, зачистка)

> Исторические отчёты по шагам, вынесенные из `IMPLEMENTATION_PLAN.md` (компактирование 2026-12-03).
> Архив: не обновляется. Актуальное состояние — `docs/CURRENT_STATE.md`, план и открытые задачи — `IMPLEMENTATION_PLAN.md`.

---

## Отчёт: Шаг 3c.7b-3 — P6: загрузка в drawer'е, очередь на странице, pipeline стадий (2026-12-09)

**Ветка:** `step/3c7b3-upload-drawer` (от `main` tip `490682f`), 10 коммитов, не слита.

### Что сделано
- **Инфраструктура проверок**: `make verify` / `make verify-full` (`scripts/verify.sh`) — frontend lint/`tsc -b`/vitest/build/gen:api + `make test` (в full — плюс test-auth/e2e/e2e-https/check-prod), компактный stdout (только упавшие блоки + PASS/FAIL), полные логи в `.tmp/`, проверка чистоты дерева (обход — `VERIFY_ALLOW_DIRTY=1`). Тип-чек в раннере — `tsc -b`: `tsc --noEmit` в этом проекте молча ничего не проверяет (нашлось при ревью, исправлено отдельным коммитом).
- **Очередь на уровне страницы**: `UploadProvider` + `useUpload` (`features/upload/upload-context.tsx`) владеют `UploadQueue`, `GET /api/config`, публикацией hidden-model-ids и картой `stageById`; `UploadPanel` стал чистым видом (своей очереди больше нет). `UploadQueue.getModelId` — публичный доступ к id модели (живой/финальный), чтобы строка «Готово» ссылалась на вьюер.
- **Drawer** (`UploadDrawer.tsx`): desktop — колонка 420px справа, ≤768px — bottom-sheet (`max-height:88dvh`); `role=dialog aria-modal`, Esc/backdrop/кнопка, focus-trap, возврат фокуса на триггер, `inert` на контенте; входная анимация — transform/opacity + reduced-motion.
- **Триггеры**: пункт «Загрузить» в сайдбаре (сначала закрывает мобильное меню) и кнопка в мобильной шапке; счётчик активных — бейдж рядом с кнопкой (вне кнопки) + `aria-label`.
- **Drop-zone + глобальный DnD**: drop-zone (кнопка «Выбрать файл» → скрытый focusable `input`, `accept` из конфига); window-level оверлей только при `Files` в `dataTransfer.types`, счётчик dragenter/dragleave, сброс → открыть drawer + очередь.
- **Pipeline**: `upload-stages.ts` (`PIPELINE_STAGES`, `currentStageId`, `stagesView(status, reached)`) + `UploadPipeline`/`UploadQueueItem`; стадии Подготовка → Загрузка NN% → Проверка → Готово («Обработка» Фазы 6 вставляется тем же списком); ошибка помечает стадию; `role=progressbar` с `aria-valuenow`/`aria-valuetext`; один throttled `role=status` (≤1/с), список — не `aria-live`; заливка — `transform: scaleX`.
- **Найдено гвардами и исправлено**: `.app-shell { overflow: clip }` (кадры входной анимации drawer'а давали документу оверфлоу +296px — ловил `viewport-overflow.spec.ts`); `opacity:0.7` у отменённой строки ронял AA-контраст → приглушено только имя (axe); бейдж-счётчик внутри подписанной кнопки — axe serious `label-content-name-mismatch` → бейдж вынесен наружу; ссылка на вьюер давала `/spa/spa/models/...` (лишний префикс при `basename=/spa`) → `/models/:id`; удалён мёртвый CSS `.upload-item*`/`.upload-progress*` из `index.css` (нашёл субагент).
- **Тесты**: unit — `upload-stages.test.ts` (7), `UploadPipeline.test.tsx` (4), `UploadPanel.test.tsx` переписан под контекст (8) — итого vitest **169 / 17 файлов**; e2e — новый `upload-drawer.spec.ts` (6 тестов), `upload.spec.ts` переписан под drawer (8), `viewport-overflow.spec.ts` +drawer/+мобильная панель/+drag-оверлей, axe (пустая панель / очередь во всех стадиях / ошибка), Tab-порядок и тач-мишени обновлены.
- **Кадры**: `3c7b3-drawer-empty-desktop.png`, `3c7b3-drawer-queue-desktop.png`, `3c7b3-drawer-queue-mobile.png`, `3c7b3-drag-overlay-desktop.png` (только `make screenshots`); «до» из git: `3c7b3-before-panel-desktop.png`, `3c7b3-before-library-{desktop,mobile}.png`; `3c6-*`/`3c7b2-*` перегенерированы. `compare.html` — раздел 15.
- **TD-42 закрыт**: логины screenshot-спека фиксированы (`shot-login`, `shot-library`, `shot-404`, `shot-mobile`, `shot-failed`, `shot-loading`, `shot-webgl`, `shot-7b2`, `shot-progress`, `shot-7b3`), кадры снимаются с `caret: 'hide'`. **TD-43** — измеренный остаточный шум растеризации: два прогона подряд на одной сборке/стенде дают `changed(>7) ≈1.1–1.4k px`, `avgD ≤0.11`; mid-flip кадр — 11.5k px, `avgD 0.92`; содержание и layout не меняются.
- **Документы**: ADR 0022 «Поправка 3c.7b-3», `PORT_PLAN.md` (P6 → выполнен; P7 → отложен до после Фазы 6), README (drawer/pipeline/`make verify`), `CURRENT_STATE.md` §2c, `TECH_DEBT.md` (TD-42/43, ссылка TD-40), локальный `IMPLEMENTATION_PLAN.md` (NEXT: слияние 3c.7b-3).

### Что проверено (команды → результат)
`make verify-full` (2026-12-09) → **PASS**: lint 0; `tsc -b` ✓; vitest **169 passed (17 файлов)**; `npm run build` ✓ (index JS 345.80 kB / gzip 107.98 kB; CSS 34.30 / 7.59 kB; ViewerPage без изменений); `gen:api:check` ✓; `make test` — Models 81 + Gateway 111 (0 failed); `make test-auth` — 32; `make e2e` — **99 passed / 3 skipped**; `make e2e-https` — **101 passed / 1 skipped**; `make check-prod` — PASS; `make screenshots` — 12 passed / 1 skipped. Skipped: 2 https-only теста `https-viewer.spec.ts` на http-стенде + 1 кадр `3c7b2a` в неклассическом проекте (в https-прогоне — только он). Бандл к базе 3c.7b-2b (gzip -9, по собранным артефактам): CSS 29,517 → 34,295 B (+660 B gzip), index JS 338,896 → 345,795 B (+1,734 B gzip), ViewerPage 1,012,108 B без изменений — **+2.3 kB gzip**, бюджет ≤15 kB соблюдён.

### Что не сделано
- Слияние в `main` и пуш — за человеком.
- 3c.7b-4 (P7: 3D-сцена вьюера + адаптивный менеджер качества + `auth-object.glb`) — **отложен до после Фазы 6**.
- Стадия «Обработка» в pipeline не показывается (задел готов: `PIPELINE_STAGES` расширяется одним элементом) — ждёт Фазу 6.
- Остальные экраны из инвентаря Фазы 3 — не начаты.

### Риски и наблюдения
- Остаточный шум кадров (TD-43): байтовой идентичности между прогонами нет — кадры сравнивать с допуском (`d>7` + `avgD`), а не `cmp`.
- Локальный Qwen-субагент не укладывается в лимит 30 мин на больших задачах реализации: из трёх запусков один (read-only поиск висячих ссылок) успешно нашёл мёртвый CSS и устаревший README, два (реализация drawer и интеграции) упёрлись в таймаут (успели записать файлы) — их работу довёл основной агент (правило §11.7). Вывод для планирования: широкие задачи субагентам не давать, только узкие.
- Нагрузка на стенд выросла: полный `make e2e` — 99 тестов (~1 мин самих тестов, доминирует сборка стенда).

### Решения, ждущие подтверждения
- Слияние `step/3c7b3-upload-drawer` в `main`.
- Визуальное подтверждение кадров `3c7b3-*` и раздела `#s-7b3` в `compare.html`.
- Приемлемость остаточного шума кадров (TD-43) либо отдельная задача на байтовую стабильность.
- Расход запросов основной модели на шаг: ≈35 ходов (разведка/план ≈10, контракт+Makefile ≈4, запуск/интеграция субагентов ≈4, e2e-итерации ≈9, документы/коммиты ≈8).
- **Субагенты**: 3 запуска — 1 успешный (read-only поиск висячих ссылок), 2 таймаута (реализация drawer и интеграции); их работу довёл основной агент по §11.7.

---

## Отчёт: Шаг 3.0 — Публичный S3 (закрытие TD-3) (2026-11-22)

**Ветка:** `step/3.0-public-s3` (из `main`).

### Что сделано
- `MinioOptions.PublicEndpoint` + `FileStorageService`: **два клиента Minio SDK** — внутренний (`storage:9000`) для всех операций с данными (put/get/статистика), публичный (`PUBLIC_S3_ENDPOINT`) — только для подписи presigned URL. `Program.cs`: `builder.Configuration["Minio:PublicEndpoint"]`.
- `infra/compose.yml`: S3 хранилища публикуется `127.0.0.1:${S3_PUBLIC_PORT:-9000}:9000`; `storage` получает `-s3.allowedOrigins=${S3_CORS_ORIGINS:-http://localhost:8080}` (CORS на стороне S3, ADR 0009); `web` получает `PUBLIC_S3_ENDPOINT`.
- `infra/env/.env.example`: `S3_PUBLIC_PORT=9000`, `PUBLIC_S3_ENDPOINT=http://localhost:9000`, `S3_CORS_ORIGINS=http://localhost:8080` (с комментариями про прод: поддомен + точный Origin).
- `README.md`: раздел «Публичный S3» (dev + сервер: поддомен, реверс-прокси, Host совпадает с подписанным, CORS origin, `PUBLIC_S3_ENDPOINT` = публичный адрес).
- Документация: сценарий 16 в `CURRENT_STATE.md` §8/§10 (прямой PUT из браузера), TD-3 закрыт в `TECH_DEBT.md`, пометка в Фазе 5 (пункт «публичный endpoint» больше не нужен).

### Что проверено (команды → результат)
- `make test` → монолит собирается 0 ошибок; gateway-тесты 6/6.
- `make down && make up` → 4 контейнера Up; live/ready 200.
- CORS (SeaweedFS 4.54, фактический флаг `-s3.allowedOrigins`): preflight `OPTIONS` с разрешённым origin → **200** + `Access-Control-Allow-Origin/Methods`; с чужим origin → **403**.
- Загрузка GLB через Gateway → 200; в ответе `previewUrl`/`thumbnailUrl` с хостом **`http://localhost:9000`** (не `storage:9000`); presigned PUT по публичной ссылке из docker-сети → 200.
- **Chromium (headless, `playwright-core`), сценарий 16:**
  1. логин → дашборд: OK;
  2. upload GLB через UI: OK, карточка появилась;
  3. превью: все `<img>`-превью карточек загружены **прямо из `http://localhost:9000`** (весь набор presigned GET → 200); — в baseline это было «пустая область» (TD-3);
  4. **прямой presigned PUT из страницы браузера → 200**, объект в S3 цел (размер и содержимое сверены) — путь «браузер → S3» для будущего SPA-флоу подтверждён.
- Полный чек-лист 1–16 через Gateway: все ожидаемые коды (200/409/401/400/200-с-cookie/401-без-cookie), static `.glb` → `Content-Type: model/gltf-binary`, presigned GET с хоста → 200, прямой PUT с хоста → 200.
- Скриншот дашборда с загруженными превью: `docs/screenshots/step3-dashboard-preview.png`.

### Важно (находка по текущему UI)
- «3D-превью» карточек в текущем Razor-UI — это **SVG-заглушки** (`<img class=asset-thumb>`), т.к. монолит всегда создаёт thumbnail; ветка Three.js/canvas в `home-dashboard.js` для загруженных файлов **не выполняется** (карточка всегда имеет `<img>`). Для будущего фронтенда (3a+) это значит: реальный 3D-вьюер — новая функция, не перенос. Зафиксировано в инвентаре экранов (3a).

### Что не сделано
- Прод-сервер (3dpaint.tw1.su) не тронут: инструкция по выводу S3 наружу — в README (поддомен + реверс-прокси + CORS origin).
- Монолит не переписывали под «новый» S3-клиент: паттерн «два клиента» добавлен минимально (без смены Minio SDK) — смена SDK будет в Фазе 5 вместе с Models Service.

### Риски / замечания
- В dev S3 доступен с хоста на `127.0.0.1:9000` с root-ключами — только для разработки (документировано в README).
- Presigned URL привязаны к подписанному Host: при смене `PUBLIC_S3_ENDPOINT` старые ссылки ломаются (допустимо: URL живут 1 час).
- CORS origin — точный список из env; `*` не используется.

### Вопросы к человеку
- Подтвердить шаг 3.0 и слить `step/3.0-public-s3`.
- Подтвердить, что dev-публичный S3 на `127.0.0.1:9000` допустим.

---


---

## Отчёт: Подшаг 3a — каркас SPA, маршруты Gateway, OpenAPI (2026-11-23)

**Ветка:** `step/3a-frontend-skeleton`.

### Сделано

1. **Инвентарь экранов** (субагент + сверка главным агентом) → `docs/CURRENT_STATE.md` §11:
   - 2 экрана (Auth, Home), их JS (свой/чужой), вызовы в бэкенд, данные;
   - таблица «экран → JSON-эндпоинты для SPA» (реализовано только минимум: `/api/health`, `/api/me`);
   - 3D-вьюер модели — **новая функция** (в Razor-UI превью — SVG-заглушки; проверено, что `GLTFLoader` грузит GLB из S3 через presigned GET из origin Gateway).
2. **Frontend-каркас** `frontend/`: React 19 + Vite 7 + TS strict, ESLint 9 + Prettier, Vitest (jsdom, 2 теста), `openapi-fetch` + типы из OpenAPI (`npm run gen:api`), Dockerfile multi-stage (`node:20.19.5-alpine3.22` → `nginx:1.28.3-alpine`, SPA-fallback, immutable-кэш `/assets/`).
3. **Compose:** сервисы `frontend` (nginx) и `frontend-dev` (Vite HMR, профиль `dev`; `make up-dev`); Gateway получает `Upstream__Frontend`.
4. **Gateway:** маршруты `/api/{**}` → монолит (Order 1), `/assets/{**}` → frontend (2), `/spa/{**}` → frontend с `PathRemovePrefix /spa` (3), `{**}` → монолит (4); 4 новых теста приоритетов (всего 10).
5. **Монолит (минимум для SPA):**
   - `ApiStatusController`: `GET /api/health` (публичный), `GET /api/me` (JWT);
   - OpenAPI (Swashbuckle 7.2.0) только для `/api/**` (`ApiOnlyDocumentFilter`), `OpenApi:Enabled` в dev-стэке; upload исключён из документа (Swashbuckle не моделирует `IFormFile` — TD-22);
   - `/api/**` на `[Authorize]`-эндпоинтах без cookie → **401 JSON** (middleware до authorization; legacy-пути без изменений) — TD-23 (antiforgery) зафиксирован;
   - cookie `jwt`: явные `HttpOnly/Secure/SameSite=Lax/Path=/` (проверено в браузере: Chromium принимает Secure-cookie на loopback).
6. **Документы:** ADR 0011 (SPA + cookie-auth + схема маршрутов + стек), `CURRENT_STATE.md` §11 + сценарии 17–18 в чек-листе, `TECH_DEBT.md` (TD-22, TD-23), `README.md` (секция SPA + `make up-dev`).

### Проверено (команда → результат)

- `make test` → монолит: 0 ошибок (7 пред. предупреждений, были до шага); Gateway-тесты: **10/10 passed**.
- `cd frontend && npm ci && npm run lint && npm test && npm run format:check && npm run build` → всё зелёное (2 теста passed; build ~294 КБ JS).
- `make down && make up` → 5 контейнеров (db, storage, web, gateway, frontend) Up; `live/ready` → 200.
- Полный чек-лист через Gateway `http://127.0.0.1:18080`: сценарии 1–16 — ожидаемые коды; `GET /spa/` → 200 (SPA), `/spa/любой/путь` → 200 (fallback), `/assets/*.js` → 200, `GET /api/health` → 200 JSON, `GET /api/me` без cookie → 401 **JSON** `{"code":"unauthorized",...}`, с cookie → 200.
- **Chromium (headless):** SPA грузится (title `3DPAINT`), кнопка «Проверить /api» показывает `/api/health` → `{"status":"ok",...}` и `/api/me` → 401 (не авторизован), page errors — нет (скриншот `docs/screenshots/step3a-spa-stub.png`); логин через форму → cookie `jwt` (secure, httponly, Lax) → `GET /api/me` из браузера → **200** c данными пользователя.
- `docker compose config` (обычный и с `dev`-профилем) → валиден.

### Решения, ждущие подтверждения (выбрано рекомендуемое)

1. **UI-фреймворк: React 19 + Vite 7 + TS strict** (вместо Vue/Svelte/vanilla). Альтернативы: Vue 3 (аналогичный объём), vanilla TS (меньше абстракций, но больнее будет вьюер). Стоимость переключения до 3c — пересоздание каркаса (1–2 дня), Gateway/маршруты не меняются.
2. **Без префикса `/legacy`:** старые Razor-страницы остаются на прежних URL (catch-all → монолит), SPA — под `/spa/**` (решение человека 2026-11-22, зафиксировано в ADR 0011).
3. **Swashbuckle 7.2.0** (а не .NET 8 built-in `Microsoft.AspNetCore.OpenApi`): монолит на .NET 8, Swashbuckle стабильнее и сразу даёт Swagger UI в dev; built-in OpenApi — тоже допустим, переключение = смена генератора `gen:api` (недорого).
4. **401 JSON middleware до authorization** (а не `OnChallenge`/`OnForbidden` в JwtBearerOptions): события пишут ответ, а хэндлер продолжает менять `StatusCode` → повреждение chunked-ответа (проверено: `net::ERR_INCOMPLETE_CHUNKED_ENCODING` в браузере). Middleware short-circuit'ит до авторизации.
5. **Dev-профиль Vite** (`make up-dev`, порт 127.0.0.1:5173) — опциональный режим HMR; прода-путь всегда nginx-сборка.

### Предложенный порядок переноса экранов (3c), с оценкой и разбивкой PR

| # | Экран/функция | Размер | Что нужно в монолите (JSON) | PR |
|---|---|---|---|---|
| 1 | Вход + регистрация (`/spa/login`) | **малый** | `POST /api/auth/login`, `/register` (обёртки над существующими; form→JSON), `POST /api/auth/logout` (новый), `GET /api/me` (есть) | PR-1 |
| 2 | Библиотека моделей (`/spa/`) | **средний** | `GET /api/files` (есть), upload — дописать в OpenAPI (TD-22) или оставить прямой multipart | PR-2 |
| 3 | 3D-вьюер модели (`/spa/models/:id`) — **новая функция** | **большой** | `GET /api/files/{id}` (+ свежий presigned), UV-check для paint (ADR 0010) | PR-3 (можно разбить: загрузка/рендер → управление/освещение) |
| 4 | Загрузка модели (SPA → монолит/presigned) | **средний** | сейчас multipart через монолит; presigned-PUT из браузера — с Фазой 5 | PR-4 |
| 5 | Зачистка (3d) — только после подтверждения человека | малый | — | PR-5 |

Paint (6.5) и AI — вне Фазы 3.

### Не сделано / отложено

- Экраны **не переносились** (3a — только каркас); Razor-страницы, `wwwroot/lib`, MVC-контроллеры на месте.
- `gen:api` требует работающий стэк (OpenAPI берётся с `http://127.0.0.1:18080/swagger/v1/swagger.json`) — задокументировано в `frontend/README`-комментарии `package.json`.
- Playwright E2E-тесты в `frontend/` появятся с первым перенесённым экраном (в 3a проверка — внешний headless-скрипт, как во всех прошлых шагах).

### Риски и замечания

- `Secure=true` cookie на loopback работает в Chrome/Firefox (trustworthy origins), но **не** на LAN-IP без TLS — dev только с `localhost`/`127.0.0.1` (ADR 0011 §1).
- Antiforgery на `/api/**` отсутствует (TD-23): мутации пока держит `SameSite=Lax`.
- `frontend-dev` поднимает Vite внутри docker-сети и проксирует `/api` через Gateway — HMR-пересборка в контейнере медленнее локальной; для локальной разработки возможен `npm run dev` на хосте (GATEWAY_URL=http://127.0.0.1:18080).
- OpenAPI монолита отдаётся в dev-стэке (`OpenApi:Enabled=true`) — в будущем проде без TLS/защиты документ нужно будет выключать (сейчас стэк dev-only).

### Вопросы к человеку

- Подтвердить стек (решение 1) и порядок переноса (таблица выше).
- Подтвердить подшаг 3a и слить `step/3a-frontend-skeleton` → дальше 3b/3c по одному экрану за PR.


---


---

## Отчёт: Подшаг 3b.0 — CSRF-защита `/api/**` (Origin в Gateway + JSON-only), OpenAPI только в Development (2026-11-23)

**Ветка:** `step/3b0-csrf-origin` (от `3a0d01d`, merge 3a).

### Сделано

1. **Gateway: Origin-проверка мутаций `/api/**`** (`services/gateway/Middleware/OriginCheckMiddleware.cs`, зарегистрирован в `Program.cs` после `UseForwardedHeaders`, до health checks и reverse proxy — отклонённый запрос не доходит до монолита):
   - проверяются `POST/PUT/PATCH/DELETE` на `/api/**`; `GET/HEAD/OPTIONS` и все не-`/api` пути (Razor-формы) не трогаются;
   - `Origin` (fallback — `Referer` → `scheme://authority`) должен совпадать с разрешённым;
   - разрешённые origin: настройка `PublicOrigin` (env `PUBLIC_ORIGIN`, comma-separated); по умолчанию `http://localhost:{WEB_PORT}` (`WEB_PORT` — тот же host-порт compose, дефолт `8080`);
   - нарушение → `403`, `Content-Type: application/problem+json; charset=utf-8` (RFC 7807, те же поля, что в ProblemDetails монолита);
   - 8 новых тестов (`OriginCheckTests`: совпавший Origin доходит до апстрима; чужой Origin → 403; без Origin/Referer → 403; Referer-fallback; GET/HEAD/OPTIONS без Origin проходят; DELETE с чужим Origin → 403; не-`/api` мутации не проверяются; дефолтный Origin из `WEB_PORT`).
   - `infra/compose.yml`: сервису `gateway` теперь передаётся `WEB_PORT` (иначе дефолтный Origin `http://localhost:8080` не совпадал бы с реальным портом 18080 на dev-машине).
2. **Монолит: только JSON для мутаций `/api/**`** (`legacy/monolith/Program.cs`, middleware после `UseRouting`):
   - state-changing запрос (`POST/PUT/PATCH/DELETE`) на `/api/**` **с телом** без `Content-Type: application/json` → `415` ProblemDetails (`application/problem+json`);
   - исключены эндпоинты с form-параметрами (`BindingSource.Form/FormFile` — `POST /api/files/upload`), мутации без тела (logout, delete-by-id) и не-`/api` пути не проверяются;
   - почему это защита от CSRF: браузер не умеет слать JSON из кросс-сайтового `<form>` (только `x-www-form-urlencoded`/`multipart`/`text/plain`).
3. **OpenAPI только в Development** (`legacy/monolith/Program.cs`): `app.UseSwagger()/UseSwaggerUI()` теперь под `if (app.Environment.IsDevelopment())`; настройка `OpenApi:Enabled` удалена из кода и из `infra/compose.yml`. Dev-стэк задаёт окружение через `infra/.env` (`ASPNETCORE_ENVIRONMENT=Development`), production-подобные стэки — дефолт `Production` → `/swagger/**` = 404.
4. **Compose/env:**
   - `infra/compose.yml`: `web` → `ASPNETCORE_ENVIRONMENT=${ASPNETCORE_ENVIRONMENT:-Production}`; убрана `OpenApi__Enabled=true`; `gateway` получает `WEB_PORT`;
   - `infra/env/.env.example`: `ASPNETCORE_ENVIRONMENT=Development` (с комментарием: единственный способ включить OpenAPI для `gen:api`), расширен комментарий `WEB_PORT` (теперь ещё и дефолтный CSRF-Origin).
5. **Документы:** ADR 0011 — новый раздел 6 «CSRF-защита» (+ правки §1, §4, «Последствия»); `CURRENT_STATE.md` — §3 (415-middleware, OpenAPI gate), чек-лист (+4 пункта 3b.0), пометка про OriginCheck в Gateway; `TECH_DEBT.md` — TD-23 частично закрыт (три уровня защиты; финальная модель — Фаза 4).

### Проверено (команда → результат)

- `make test` → `Build succeeded`, **0 ошибок**, **7 предупреждений = ровно baseline** (проверено сборкой чистого `3a0d01d` в worktree — те же 7); Gateway.Tests **20/20 passed** (12 прежних + 8 новых).
- `cd frontend && npm ci && npm run lint && npm test && npm run format:check && npm run build` → всё зелёное (2 теста, format OK, build 293.84 kB). Фронтенд в шаге не менялся.
- **Playwright E2E: не применимо** — E2E-сьют в `frontend/` появится с первым перенесённым экраном (решение 3a); UI в 3b.0 не менялся.
- `make up` → 5 контейнеров Up; монолит работает в `Development` (проверено `ASPNETCORE_ENVIRONMENT` в контейнере).
- Живые проверки через Gateway `http://127.0.0.1:18080` (curl):
  | Запрос | Ожидание | Факт |
  |---|---|---|
  | `POST /api/x`, `Origin: http://evil.example` | 403 `application/problem+json` | ✅ 403, тело RFC 7807 |
  | `POST /api/x`, без Origin | 403 | ✅ |
  | `POST /api/x`, Origin свой, `Content-Type: text/plain` + тело | 415 `application/problem+json` | ✅ |
  | `POST /api/x`, Origin свой, тело без Content-Type | 415 | ✅ |
  | `POST /api/x`, Origin свой, JSON | проходит проверку (404 — пути нет) | ✅ |
  | `DELETE /api/models/1` без тела, Origin свой | не 403/415 | ✅ 404 |
  | `POST /api/files/upload`, Origin свой, multipart (пустой файл) | не 415 (form-исключение) | ✅ 401 (auth) |
  | `GET /api/health` без Origin | 200 | ✅ |
  | `GET /Account/Auth` (Razor) | 200 | ✅ |
  | `GET /spa/` | 200 | ✅ |
  | `GET /swagger/v1/swagger.json` (dev, Development) | 200 | ✅ |
- **Production-режим** (разовый контейнер монолита с `ASPNETCORE_ENVIRONMENT=Production` на dev-сети): `/api/health` → 200; `/swagger/v1/swagger.json` → **404**; `/swagger/` → **404**; 415-middleware работает. Контейнер удалён.
- **Регрессия старых сценариев через Gateway (curl):** Razor-регистрация нового логина → 200; логин → 200 + cookie `jwt`; `GET /api/me` с cookie → 200; `GET /api/files` → 200; `POST /api/files/upload` (GLB, с cookie и Origin) → 200, файл в `UserFiles` + S3.
- `docker compose config` → валиден.

### Решения, ждущие подтверждения (выбрано рекомендуемое)

1. **CSRF-модель = `SameSite=Lax` + Origin-проверка в Gateway + JSON-only-правило монолита.** Antiforgery/double-submit для JSON API **не** используются: браузер ставит `Origin` принудительно (подделать кросс-сайтом нельзя), а кросс-сайтовый `<form>` JSON не слёт; antiforgery добавил бы эндпоинт выдачи токена + ручную инъекцию заголовка в сгенерированный клиент. Аргументы и ограничения — ADR 0011 §6. Финальная модель — при выносе Auth (Фаза 4).
2. **Origin-проверка только для мутаций `/api/**`.** Не-`/api` пути (Razor-формы `/Account/*`) не трогаются — иначе сломалось бы существующее UI; `GET/HEAD/OPTIONS` не проверяются (идемпотентны, cookie не утекает).
3. **Не-браузерные клиенты без Origin** (curl-скрипты, CI, внутренний инструментинг): read-only методы ходят свободно; мутации `/api/**` такой клиент обязан передавать один из разрешённых Origin (задокументировано в ADR 0011 §6). Альтернатива (отдельный service-токен для внутреннего трафика) не введена — появится, если понадобится.
4. **Fallback на `Referer`** при отсутствии `Origin` (некоторые старые браузеры/клиенты шлют только Referer); origin извлекается как `scheme://authority`.
5. **Dev-стэк теперь поднимает монолит в `Development`** (OpenAPI нужен для `npm run gen:api`): в dev доступны Swagger UI и детальные страницы исключений; production-подобный стэк (`infra/compose.yml` без `infra/.env`) остаётся `Production` → `/swagger/**` = 404, проверено разовым контейнером. Альтернатива (отдельный dev-флаг `OpenApi:Enabled`) отклонена: настройка, включающая Swagger в Production, — ровно то, что этот шаг закрывает.
6. **415 для неизвестных `/api`-путей тоже** (middleware стоит до маршрутизации): `POST /api/неизвестный` с `text/plain` → 415, а не 404. Принято: 415 честнее (тип контента невалиден независимо от пути).
7. **`WEB_PORT` передан в контейнер Gateway** как переменная окружения (используется только для дефолтного Origin). Не секрет; альтернатива — отдельный `PUBLIC_ORIGIN` в `.env` (доступен через `PublicOrigin` при необходимости).

### Не сделано / отложено

- Antiforgery ни где не добавлен (включая Razor-формы) — по решению 1.
- Unit-тестов у монолита нет (тест-проект появится на Фазе 4/5) — 415-middleware покрыт живыми проверками выше.
- Rate-limiting, защита Swagger UI в dev отдельным логином — не в скоупе шага.
- Дальше по плану: 3b (JSON-эндпоинты для экранов) → 3c.1 (экраны входа/регистрации).

### Риски

- Origin-заголовок подделываем не-браузерным клиентом — но не веб-страницей с чужого сайта (это ключевая CSRF-угроза); см. решение 3.
- Монолит в `Development` в dev-стэке: детальные страницы исключений (stack trace) видны через Gateway при сбоях — приемлемо для dev, в production-стэке окружение `Production`.
- `infra/.env` (gitignored) на dev-машине получил `ASPNETCORE_ENVIRONMENT=Development`; на чистой копии (`cp infra/env/.env.example infra/.env`) значение уже в образце.

### Субагенты

Не использовались: шаг небольшой, весь код и проверки выполнены главным агентом.

### Вопросы к человеку

- Подтвердить решения 1–7 (особенно 1 — CSRF-модель) и слить `step/3b0-csrf-origin` → дальше 3b (JSON-эндпоинты) и 3c.1 (экраны входа/регистрации).

---


---

## Отчёт: Подшаг 3c.1 — Экраны входа/регистрации + JSON auth API (2026-11-24)

**Ветка:** `step/3c1-auth-screens` (от `2e863e6`, merge 3b.0).
**Коммиты:** `793bdb8` (monolith auth API) → `baf11b6` (gateway origin) → `75d63a8` (frontend screens) → `6d46680` (E2E) → `dfbe622` (infra dev-origin) → `f09a166` (docs).

### Что сделано

1. **Монолит (JSON auth API для SPA, Razor не тронут):**
   - `Controllers/AuthApiController.cs` (`[ApiController]`, `[AllowAnonymous]`):
     `POST /api/auth/login` (200 `AuthUserDto` / 401 ProblemDetails «Неверный логин или пароль» / 400 `ValidationProblemDetails`),
     `POST /api/auth/register` (201 `AuthUserDto` / 409 «Такой логин уже существует» / 400),
     `POST /api/auth/logout` (204, удаляет cookie).
   - `Models/Api/LoginRequest.cs`, `RegisterRequest.cs` (`DateOnly` birthDate), `AuthUserDto.cs`.
   - `Services/AuthCookie.cs` — единственный источник опций cookie `jwt` (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`); используют и Razor (`AccountController`), и JSON API — флаги идентичны.
   - `GET /api/me` переведён с anonymous object на `AuthUserDto`, 401 — ProblemDetails.
   - Явные `[ProducesResponseType]` — Swashbuckle генерирует тела ответов, `npm run gen:api` даёт типизированные `AuthUserDto`/`ProblemDetails`/`ValidationProblemDetails`.
   - Пароли: тот же `IAccountService` (SHA-256+salt), хранение не менялось.

2. **Gateway (усиление CSRF, ADR 0011 §6.1):**
   - `OriginCheckMiddleware`: origins сравниваются **разбором URL** (`scheme + host + эффективный порт`), не строковым префиксом. `Referer: http://localhost:8080.evil.com` → 403; `https://example.com:443` == `https://example.com`; литерал `Origin: null` → 403; невалидные `Referer` не роняют middleware.
   - **Найден и исправлен баг:** env `PUBLIC_ORIGIN` молча игнорировался (middleware читал `PublicOrigin`, а lookup .NET 10 по env-ключу case-sensitive) — Gateway тихо работал с дефолтным origin. Чтение обоих вариантов + регрессионный тест `PublicOrigin_env_var_spelling_is_read` (на старой версии теста не проходил).
   - 5 новых тестов: evil-домен-продолжение, `Origin: null`, Referer со своим origin + путь/query, нестандартный порт, default-порты. Итого 28 тестов.

3. **Frontend (экраны):**
   - `src/api/auth.ts`: `login/register/logout`, `ApiError` (ProblemDetails: `detail` + полевые `errors`, нормализация PascalCase→camelCase), `useMe()` (TanStack Query, `queryKey ['me']`, 401 → `null`).
   - `LoginPage` (autocomplete username/current-password), `RegisterPage` (name/new-password, date, лимиты как в валидации), `ProtectedRoute` (pending → «Загрузка…», 401 → `/login` с `state.from`), `IndexRedirect` на `/spa/`, `LibraryPage`-заглушка с logout.
   - Отображение ошибок 401/409/400 из ProblemDetails; поле-ошибки для валидации.
   - Vitest: 11 тестов (3 файла), `MemoryRouter`, stateful-моки `/api/me` под cookie-поведение.
   - Playwright E2E (`e2e/auth.spec.ts`, 4 теста): redirect гостя, register→library→logout→login→logout, 409 занятый логин, полевая ошибка короткого пароля. **Базовый URL — `http://localhost:18080` (через Gateway**, `WEB_PORT` из окружения; `127.0.0.1` не используется — Origin-проверка).
   - `.gitignore`: `test-results/`, `playwright-report/`.

4. **Dev-origin (требование 1) и infra:**
   - `infra/compose.dev.yml` (новый, подключается **только** `make up-dev`): Gateway `PUBLIC_ORIGIN=http://localhost:{WEB_PORT},http://localhost:5173`.
   - `infra/compose.yml`: Gateway получил `- PUBLIC_ORIGIN=${PUBLIC_ORIGIN:-}` (деплой-пасс-тру, пусто = дефолт).
   - `frontend-dev`: убран `VITE_BASE=/spa/` (Vite `base: "/"`) — работают и прямой вход `http://localhost:5173/spa/**`, и через Gateway `/spa/**` (префикс Gateway снимает).
   - `Makefile`: `up-dev` использует `COMPOSE_DEV` (+compose.dev.yml); `down` теперь с `COMPOSE_PROFILES=dev` — иначе Vite-контейнер переживал `make down` (он работает под root в контейнере и пишет root-файлы в замонтированный `frontend/` — из-за него пришлось переделать `node_modules`; старое дерево лежит в `frontend/node_modules.root-owned/`, gitignored, удалить нужно `sudo rm -rf`).
   - `infra/env/.env.example`: добавлена `PUBLIC_ORIGIN` с комментарием.
   - Live-проверки: register/login через Vite-прокси с `Origin: http://localhost:5173` → 201/200 + cookie, `/api/me` → 200; `Origin: http://evil.com` → 403; **production-профиль (`make up`): `Origin: http://localhost:5173` → 403** (dev-origin не просачивается).

5. **Документы:** README (SPA-раздел: экраны, HMR+dev-origin, E2E; новый раздел «Деплой на сервер»: `PUBLIC_ORIGIN=https://<домен>`, `S3_CORS_ORIGINS` тот же origin, `ASPNETCORE_ENVIRONMENT=Production`, не копировать dev-`infra/.env`, X-Forwarded-Proto, чек-проверки); ADR 0011 §6.1 (усиление + баг env + dev-origin); `CURRENT_STATE.md` (§3, §4, §11.3, §11.5).

### Что проверено (команды и результат)

- `make test`: Build succeeded, **7 warnings (baseline)**, `Passed! 28/28 Gateway.Tests`.
- `cd frontend && npm ci && npm run lint && npm test && npm run build`: lint 0 problems; Vitest `3 files / 11 tests passed`; build ok.
- Playwright E2E: `WEB_PORT=18080 npx playwright test` → **4 passed**, базовый URL `http://localhost:18080` (через Gateway).
- Live через Gateway `http://127.0.0.1:18080` (production-профиль): register 201/409, login 401/200, `/api/me` 200/401, logout 204→401; `Set-Cookie: jwt=...; path=/; secure; samesite=lax; httponly`.
- Live `make up-dev`: Vite 5173 + Gateway — login/mutation из origin 5173 → 200/201; evil → 403; после `make down && make up` — origin 5173 → **403** (негатив).
- Чек-лист CURRENT_STATE: `/api/health` 200; `/spa/login` 200 (собранный SPA); Razor `/` → редирект на `/Account/Auth` 302; OpenAPI в dev-стэке отдаётся (генерация клиента).

### Что НЕ сделано (сознательно)

- Вьюер 3D, загрузка, `DELETE /api/files/{id}` / `GET /api/files/{id}` — 3c.2/3c.3.
- Переключение корня `/` на SPA — шаг 3d, после подтверждения.
- Зачистка Razor/`wwwroot/lib` — 3d.
- `ApiCheck`-компонент в `LibraryPage` оставлен (визуальная проверка API из SPA) — убрать в 3d.

### Риски

- Origin-проверка не покрывает не-браузерных клиентов без заголовка Origin для мутаций (принято в 3b.0, документировано).
- `SameSite=Lax` + Origin — временная CSRF-модель до Фазы 4 (ADR 0011 §6).

### Решения, ждущие подтверждения

1. **Dev-origin через `infra/compose.dev.yml`** (отдельный оверлей, подключается только `make up-dev`), а не переменная в общем compose/.env — чтобы `http://localhost:5173` никогда не попал в production-стек. Альтернатива (переменная `DEV_ORIGINS` в .env) отклонена: риск забыть очистить.
2. **Vite `base: "/"` в dev** (убран `VITE_BASE=/spa/`): работают и прямой `localhost:5173/spa/**` (SPA fallback), и через Gateway (префикс снимается). Собранный (nginx) режим не менялся: base `/`, ассеты — через Gateway-роут `/assets/**` (ADR 0011).
3. **Регрессионный фикс env `PUBLIC_ORIGIN`** (баг 3b.0, не пойманный тестами): чтение и `PublicOrigin`, и `PUBLIC_ORIGIN`. До фикса env-переменная молча игнорировалась — все живые проверки 3b.0 проходили по дефолтному origin.
4. **`/spa/` (IndexRedirect)**: гость → `/spa/login`, авторизованный → `/spa/library` (вместо заглушки) — до 3c.2 библиотека-заглушка всё равно целевой экран.
5. **Register сразу логинит** (cookie в ответе 201) — без отдельного «подтверждение регистрации».

### Субагенты

Не использовались: шаг самодостаточный; весь код, тесты и live-проверки выполнены главным агентом.

### Вопросы к человеку

- Подтвердить решения 1–5 и слить `step/3c1-auth-screens` → дальше 3c.2 (библиотека: список моделей, превью, удаление с подтверждением).
- Очистка (нужен root, агент не может): `sudo rm -rf /home/kodt/projects/3DPAINT/frontend/node_modules.root-owned /tmp/3dpaint-baseline` — root-артефакты от контейнера Vite (3c.1) и baseline-сравнения (3b.0). После удаления из `frontend/.gitignore` и `eslint.config.js` можно убрать временные ignore-записи.


---

## Отчёт: Подшаг 3c.1a — Hardening: rate limit логина/регистрации + dev-контейнер без root (2026-11-24)

**Ветка:** `step/3c1a-hardening` (от актуального `main`, после слияния 3c.1), 4 коммита:
`00045ca` (gateway-код), `5f11737` (rate-limit конфиг в compose/env.example), `78ea27f` (dev-контейнер), `5e28ce1` (docs/ADR).

### Что сделано
1. **Rate limit на Gateway** (`services/gateway/Middleware/`, ADR 0011 §6.2): `AuthRateLimitMiddleware` + `SlidingWindowCounter` (скользящее окно, в памяти) + `IClientKeyResolver`/`TrustedProxyClientKeyResolver`.
   - Лимитируются только `POST /api/auth/login` и `POST /api/auth/register`; дефолт **10 запросов / 60 с на клиента**; при превышении **429** `application/problem+json` + `Retry-After` (секунды до освобождения окна, min 1).
   - Ключ клиента — IP сокета; `X-Forwarded-For` уважается только если сокет-пир — доверенный прокси (`KNOWN_PROXIES` IP / `KNOWN_NETWORKS` CIDR, по умолчанию **пустые**); цепочка XFF читается справа-налево до первого недоверенного. Невалидные `KNOWN_*` — **fail-fast при старте** (502 снаружи).
   - Middleware стоит до OriginCheck: флуд с чужим Origin тоже расходует лимит.
   - Конфиг: `RATE_LIMIT_REQUESTS_PER_MINUTE`, `RATE_LIMIT_WINDOW_SECONDS` (проброшены в compose из `infra/.env`; пусто = дефолт 10/60); `.env.example` обновлён.
   - 24 новых Gateway-теста (49 всего): 429+Retry-After+problem body, независимость ключей, `/api/models` не лимитируется, GET не лимитируется, XFF-политика (untrusted/trusted/all-trusted/unparseable/null-remote), fail-fast `KNOWN_*`, env-спеллинг, свойства счётчика (window, sweep, retry>=1).
2. **Dev-профиль без root**: `frontend-dev` — `user: ${UID:-1000}:${GID:-1000}`, `node_modules` в именованном томе `vite-node-modules`, `HOME=/tmp`; one-shot `vite-node-modules-init` (root) делает `chown` тома перед стартом Vite. Временные ignore `node_modules.root-owned` из `frontend/.gitignore` и `eslint.config.js` удалены (каталог удалён человеком из-под root).
3. **Docs**: ADR 0011 §6.2 (механика, XFF-политика, ограничения, тестовый стенд), README (SPA-секция, таблица деплоя — `KNOWN_PROXIES`, dev-примечание), CURRENT_STATE (параграф 3c.1a + чек-лист), TECH_DEBT (TD-17 частично закрыт, TD-25 — in-memory счётчик).

### Что проверено (команды → результат)
- `dotnet build` (Gateway, .NET 10, TreatWarningsAsErrors) → 0 warnings, 0 errors.
- `make test` → Gateway.Tests **49 passed**.
- `docker compose -f infra/compose.yml config` и с `-f infra/compose.dev.yml --profile dev config` → OK.
- `make up-dev` → `frontend-dev` работает как `uid=1000(node)`; Vite готов; `http://127.0.0.1:5173/spa/login` → 200; Origin `http://localhost:5173` → 401 (допускается), `http://evil.example` → 403; `make down`; `find frontend -user root` → **0**.
- `make up` (production-стек, дефолты) → health 200; Origin `http://localhost:5173` → **403** (dev-origin не просочился); 10×POST login → 401, 11-й → **429** (body RFC 7807, `Retry-After: 60`).
- `RATE_LIMIT_REQUESTS_PER_MINUTE=100 make up` (тестовый стенд) → 11×POST login → все 401; E2E `E2E_BASE_URL=http://localhost:18080 npx playwright test` → **4 passed** дважды.
- Frontend: `npm ci`, `npm run lint`, `npm test` (11 passed), `npm run format:check`, `npm run build` → все OK.
- Чистый прогон E2E с **дефолтным** лимитом: 1 чистый прогон → **4 passed** (E2E делает ~6 auth-POST; повторные прогоны без restart/ожидания окна упираются в лимит — задокументировано в README).
- После проверки production-стэк восстановлен (`make down && make up`): health 200, пустые `RATE_LIMIT_*`/`KNOWN_*` в env контейнера.
- `git status` — чистое дерево; дифф только ожидаемых файлов, без секретов.

### Что НЕ сделано
- Пуш ветки: **gh-токен просрочен** (`gh auth status` → invalid) — нужен `gh auth login -h github.com` (делает человек). Коммиты локальные, всё готово.
- Durable/общий rate-limit-счётчик (Redis) — осознанно не сейчас (TD-25, вместе с инфраструктурой Фаз 4/5).
- Rate limit на другие маршруты — нет, по заданию только login/register.
- 3c.2 (библиотека) — следующий шаг.

### Риски
- In-memory счётчик: сброс при рестарте Gateway, N реплик → N× лимит (TD-25, ADR 0011 §6.2). Для dev-стенда приемлемо.
- E2E при дефолтном лимите — один чистый прогон на окно; повторяемые прогоны требуют `docker restart infra-gateway-1`, ожидания 60 с или `RATE_LIMIT_REQUESTS_PER_MINUTE=100` для стенда.
- Если Gateway поставят за reverse proxy без `KNOWN_PROXIES`, все пользователи делят один бакет (задокументировано в README-таблице).

### Решения, ждущие подтверждения
1. **Дефолт 10/60 с на клиента** и in-memory реализация (не durable) — приняты агентом; ADR 0011 §6.2, TD-25.
2. **Ключ клиента по сокет-IP, XFF только от доверенного прокси**, доверенные прокси по умолчанию пусты; `KNOWN_PROXIES` (IP) / `KNOWN_NETWORKS` (CIDR), невалидные значения — fail-fast.
3. **Rate limit стоит до OriginCheck** (флуд с чужим Origin тоже лимитируется) — принято агентом.
4. **429 как ProblemDetails + `Retry-After`** (дельта-секунды, min 1).
5. **Dev-контейнер под UID:GID хоста + именованный том `vite-node-modules` + one-shot `chown`** — принят агентом (альтернатива `user: root` отклонена; `npm_config_cache` на bind mount отклонён).
6. **E2E-стенд с повышенным лимитом** (`RATE_LIMIT_REQUESTS_PER_MINUTE=100 make up`) — только для тестирования, production-дефолт не тронут.
7. **Отдельные коммиты** (код / конфиг / dev-инфраструктура / docs), частичное применение compose.yml по hunk'ам — принято агентом.

### Вопросы к человеку
- Ре-аутентификация `gh` (`gh auth login -h github.com`) → пуш ветки и PR.
- Подтвердить решения 1–7 и слить `step/3c1a-hardening` → дальше 3c.2 (библиотека).

---


---

## Отчёт: Подшаг 3c.2 — Библиотека: /api/models + SPA-список + make e2e (2026-11-24)

**Ветка:** `step/3c2-library` (от актуального `main` с 3c.1a), 9 коммитов:

1. **`chore(infra): add make e2e — isolated Playwright stand on its own ports`** — целевой `make e2e`: compose-проект `3dpaint-e2e`, порты `E2E_PORT=18090` / `E2E_S3_PORT=19000` / `E2E_FILER_PORT=18888`, `RATE_LIMIT_REQUESTS_PER_MINUTE=100` только для стенда, readiness-ожидание, teardown `down --volumes --remove-orphans` всегда (даже при падении тестов). Основной стек и production-дефолты не тронуты.
2. **`feat(monolith): add /api/models — list, owner-scoped read, idempotent delete`** — `ModelsApiController` + DTO (`ModelDtos.cs`) + `IFileStorageService.DeleteFileAsync`.
3. **`feat(frontend): library — model list, previews, pagination, delete`** — `/spa/library`, `src/api/models.ts` (типизированный клиент из OpenAPI), 7 unit-тестов, CSS; OpenAPI-схема регенерирована (`npm run gen:api`).
4. **`test(e2e): library — list, IDOR 404, delete with S3 cleanup, DTO hygiene, pagination`** — `e2e/library.spec.ts` (6 сценариев) + общие хелперы `e2e/helpers.ts`; `playwright.config.ts` экспортирует `E2E_BASE_URL`.
5. **`chore(infra): make e2e fixes — pass env via process, own filer port for the stand`** — compose не принимает `-e VAR` (это `docker run`): env передаётся префиксом команды; SeaweedFS filer UI-порт параметризован (`S3_FILER_PORT`, дефолт 8888), чтобы стенд жил рядом с основным стеком.
6. **`docs: ADR 0013 (/api/models route), README, CURRENT_STATE`** — ADR 0013 (маршрут, owner-check в SQL, чистота DTO, порядок удаления), README (библиотека + make e2e), CURRENT_STATE (таблица маршрутов, чек-лист, §11.5, таблица 11.3).

После ревью (read-only субагент, §11) — 3 фикс-коммита:

7. **`fix(monolith): /api/models page overflow — clamp the skip count in long`** — `page=2147483647` переполнял int-арифметику `Skip` (500 вместо пустой страницы); skip считается в `long` и клэмпуется в `int.MaxValue`.
8. **`chore(infra): e2e teardown reuses $(COMPOSE)`** — `E2E_DOWN` не дублировал compose-файлы руками.
9. **`fix(frontend): library — clamp the page when the list shrinks after a delete`** — удаление последней модели последней страницы больше не оставляет пользователя на несуществующей странице (clamp в последнюю существующую, + unit-тест).

### Что сделано

**Маршрут `/api/models` (ADR 0013).** Выбран совпадающим с целевым API из ARCHITECTURE.md §7.2 — в Фазе 5 Gateway перенаправит префикс на Models Service, фронтенд не меняется. Старые Razor-эндпоинты `/api/files/**` не тронуты.

**Монолит (`ModelsApiController`):**
- `GET /api/models?page&pageSize` — страница только своих моделей (`WHERE user_id = @userId`), сортировка новые-сначала, `pageSize` 1..100 (дефолт 20), нарушение — `400` ProblemDetails.
- `GET /api/models/{id}` — деталь с presigned `thumbnailUrl` + `downloadUrl`; owner-check **в SQL** (`id = @id AND user_id = @userId`): чужой `id` — обычный `404`, не `403`.
- `DELETE /api/models/{id}` — сначала S3-объекты (оригинал + thumbnail; удаление отсутствующего объекта — no-op), потом запись в БД, `204`; ошибка S3 — `500` (запись остаётся, повтор безопасен); повторный `DELETE` — `404`.
- `FileStorageService.DeleteFileAsync` — `RemoveObjectAsync` для обоих ключей по внутреннему эндпоинту.
- DTO: только `id, name, sizeBytes, createdAt, thumbnailUrl` (+ `downloadUrl` в детали). Нет внутренних хостов, S3-ключей как полей, данных владельца.
- Monolith build: 0 ошибок, 7 warnings (baseline, новых нет).

**SPA (`/spa/library`):** список (TanStack Query + сгенерированные типы), presigned-превью с фолбэком, **один повтор запроса списка на страницу при истёкшем превью** (счётчик сбрасывается при смене страницы), пагинация «Стр. X из Y» со стрелками, удаление с inline-подтверждением (ошибка — `role="alert"` из ProblemDetails). 7 unit-тестов (Vitest).

**make e2e:** изолированный стенд (свой project name, порты, лимит 100/мин), Playwright ходит через Gateway стенда, по завершении стенд гасится вместе с данными. README обновлён, оговорка «один прогон на окно лимита» убрана.

### Что проверено (команды и результаты)

- `make e2e` — **10/10 passed два прогона подряд** (stand up → Playwright → teardown, ~1.5 мин):
  - список после загрузки, empty state;
  - **whitelist полей DTO** + отрицательные проверки (`storage:`, `storagePath`, `thumbnailPath`, `user_id`, `login`, `fullName` — отсутствуют);
  - IDOR: чужой `GET`/`DELETE` → 404, список чужого пользователя пуст, модель владельца на месте;
  - удаление: карточка исчезла, `GET`/повторный `DELETE` → 404, **старые presigned URL (download + thumbnail) больше не открываются** (S3-объекты реально удалены);
  - пагинация на 21 модели: 20 + 1, переходы по страницам;
  - `pageSize=1000` → 400;
  - 4 auth-сценария без регрессии.
- Живые curl-проверки (production-стек `make up`): list/detail/delete, IDOR 404, идемпотентный DELETE, 400 на `pageSize=1000`/`page=0`, 401 без cookie, DTO-проверки по сырому JSON.
- `dotnet build` (монолит, .NET 8): 0 ошибок, 7 warnings (baseline).
- Frontend: `npm run lint` OK; `npm test` — 19 passed; `npm run format:check` OK; `npm run build` OK.
- **Read-only субагент-ревьюер** (первый запуск ушёл в 30-мин таймаут, повтор с узким скопом — `:low` thinking): вердикт **«Можно сливать»**, критических замечаний нет. Подтверждены: XSS (нет `dangerouslySetInnerHTML`/`innerHTML`, URL только как `src`/`href`), один повтор превью без цикла, E2E cookie/Origin-гигиена, ProblemDetails, согласованность ADR 0013, чистота диффа. Два «замечания» (мёртвая страница после удаления, дублирование compose в `E2E_DOWN`) закрыты фикс-коммитами 8–9; найденное в первом прогоне переполнение `Skip` — фикс-коммитом 7. «Замечание» про идентичный presigned URL при повторе отклонено: повторный запрос того же URL не имеет смысла, фолбэк — корректное поведение.
- `git status` — чистое дерево; коммиты по явным файлам, `git add .` не использовался.

### Что НЕ сделано

- Вьюер 3D, прямая загрузка в библиотеке — 3c.3/3c.4.
- Пуш ветки — gh-токен агента просрочен; пушит человек (как в 3c.1a).
- `IMPLEMENTATION_PLAN.md` — gitignored, отчёт локальный (не коммитится).

### Риски

- E2E-гонка «API-вызов раньше, чем браузер получил ответ регистрации» — закрыта явными ожиданиями URL после `registerViaUi`; при добавлении тестов помнить: любой API-вызов после действия SPA — только после ожидания результата.
- Presigned превью живут 30 мин: на долго открытых страницах превью «отвалится» после первого повтора (показан фолбэк) — допустимо по заданию (один повтор).
- Пагинация упорядочена по `created_at` (микросекунды) + `id`: при идентичном `created_at` у двух моделей порядок — по GUID (не по имени); в E2E это не проявляется (загрузки идут последовательно).

### Решения, ждущие подтверждения

1. **Маршрут `/api/models`** (а не `DELETE /api/files/{id}`) — совпадает с ARCHITECTURE.md §7.2, зафиксировано в ADR 0013; в Фазе 5 меняется только бэкенд.
2. **Owner-check в SQL** (`id = @id AND user_id = @userId`), чужой `id` — `404`, не `403` — не раскрывает существование чужих моделей.
3. **Порядок удаления: S3 → БД.** При сбое между шагами запись остаётся (повтор `DELETE` идемпотентен: S3-часть — no-op на отсутствующих объектах); обратный порядок терял бы файлы.
4. **DTO без S3-ключей и внутренних хостов**; presigned URL по публичному эндпоинту (браузеру нужен прямой доступ). Whitelist-тест в E2E.
5. **Лимиты `pageSize` 1..100, дефолт 20; нарушение — `400`.**
6. **Один повтор списка на страницу при истёкшем превью** (счётчик сбрасывается при смене страницы) — дальше фолбэк-картинка.
7. **make e2e:** project `3dpaint-e2e`, порты 18090/19000/18888, лимит 100/мин только для стенда, `down --volumes --remove-orphans` всегда; filer-порт параметризован (`S3_FILER_PORT`, дефолт 8888 не меняется).
8. **Read-only субагент-ревьюер** прогоняет финальный дифф (IDOR, XSS, утечки DTO, лимит pageSize) — по §11; его отчёт приложен в ответе на этот отчёт.

### Вопросы к человеку

- Подтвердить решения 1–8 и слить `step/3c2-library` (пуш — человек, gh-токен агента просрочен).
- Дальше по плану Фазы 3: 3c.3 (3D-вьюер модели) / 3c.4 (загрузка с прогрессом) — по IMPLEMENTATION_PLAN.

---


---

## Отчёт: Подшаг 3c.3 — 3D-вьюер модели `/spa/models/:id` (2026-11-24)

**Ветка:** `step/3c3-viewer` (от актуального `main` с 3c.2, merge `391a537`), 6 коммитов:

1. **`feat(frontend): 3d viewer core — glb loader, model info, scene dispose, webgl check`** — чистые модули без React: `glb-loader.ts` (fetch presigned URL → стриминг тела с прогрессом → `GLTFLoader.parse` с доверенным `LoadingManager`; ошибки → `GlbLoadError` с kind http/network/parse/compression/aborted), `model-info.ts` (вершины/треугольники/меши/материалы/текстуры/размеры/UV), `scene-dispose.ts` (освобождение GPU-ресурсов), `webgl.ts` (пробник), `glbfactory.ts` (генерация валидных/битых/крупных GLB в памяти, без бинарных фикстур).
2. **`feat(frontend): viewer page — /spa/models/:id with lazy three.js chunk`** — `ViewerPage` (state machine: detail/glb/context-loss; один повтор при истёкшем URL; не-GLB → уведомление + «Скачать»; инфо-панель), `ModelScene` (Canvas: hemisphere+directional свет, drei Grid, OrbitControls + сброс, камера по bounding box, dispose на unmount), ленивый импорт (React.lazy) — three.js не грузится на login/library; `format.ts` вынесен из LibraryPage; ссылка «Открыть 3D» в библиотеке; 13 unit-тестов страницы.
3. **`test(e2e): viewer — render, info panel, gpu leak, corrupt glb, foreign 404, non-glb`** — 5 сценариев Playwright через Gateway (`make e2e`).
4. **`chore(infra): s3 cors origins for all spa origins (viewer)`** — `S3_CORS_ORIGINS`: 8080/18080/5173/18090 × localhost/127.0.0.1 (compose + .env.example + локальный .env).
5. **`docs: adr 0014 (viewer trust model), readme, current state, td-26`** — ADR 0014 (модель доверия GLB), README (маршрут + абзац вьюера), CURRENT_STATE (абзац 3c.3 + чек-лист), TECH_DEBT (TD-26 — Draco/Meshopt).

После ревью (read-only субагент, §11) — 1 фикс-коммит:

6. **`fix(frontend): viewer — fail with a message when the DTO has no downloadUrl`** — замечание ревьюера: при отсутствующем `downloadUrl` эффект возвращался рано и страница висела на «Загрузка…» навсегда; теперь — явная ошибка + unit-тест.

### Что сделано

**Вьюер `/spa/models/:id`** (защищённый маршрут, данные — `GET /api/models/{id}`; чужая/несуществующая модель → «Модель не найдена»):
- **Загрузка GLB:** браузер `fetch`-ит presigned URL (доверенный — выдал наш API) со стримингом тела и прогрессом; парсинг — `GLTFLoader.parse(arrayBuffer)` с собственным `LoadingManager`, у которого `setURLModifier` пропускает только `blob:`/`data:` — внешние URI внутри недоверенного GLB никуда не уходят (проверено тестом: `<img>` не создаётся, `material.map === null`).
- **Один повтор:** http/сеть-ошибка → новый `GET /api/models/{id}` (свежий presigned URL) и повтор; второй сбой → «Не удалось загрузить файл». Abort при уходе со страницы — не ошибка.
- **Сцена:** hemisphere + 2 directional света, drei `Grid` (инфинитная сетка), без HDR/CDN/Environment; OrbitControls + «Сбросить камеру»; камера вписывается по bounding box (первый frame); потеря WebGL-контекста → оверлей с «Перезагрузить сцену»; нет WebGL → уведомление.
- **Инфо-панель** (чистый модуль `model-info.ts`): вершины, треугольники, меши, материалы, текстуры, размеры, UV.
- **Не-GLB** (.stl/.obj/.step/.stp — whitelist монолита, макс 500 МБ): уведомление «Просмотр 3D недоступен» + ссылка «Скачать», canvas не создаётся. Вьюер — GLB-only.
- **Draco/Meshopt:** декодеры не установлены (нет CDN-WASM) → явное сообщение о неподдерживаемом сжатии (TD-26).
- **Автономность:** ни один ресурс three/drei не уходит в CDN (состав бандля: только npm-пакеты; проверено ревьюером — см. ниже).
- **Крупные модели:** GLB ~51.5 МБ (2.5M вершин, 2M треугольников) генерируется в памяти (`buildLargeGlb`) — стриминг с прогрессом и parse проходят за < 1 с (unit-тест). Бинарных фикстур в репозитории нет (лимит — 500 МБ upload монолита, отдельного лимита вьюера нет).
- **Ленивость:** three.js — отдельный lazy-чанк (~1008 КБ, gzip ~271 КБ); login/library его не грузят. `chunkSizeWarningLimit` поднят до 1100 (интринсивный размер three.js-стека).

**S3-CORS:** `S3_CORS_ORIGINS` расширен на все origins SPA (8080/18080/5173/18090 × localhost/127.0.0.1) — точные origin, без `*`. E2E-тест рендера одновременно доказывает, что presigned GET из браузера e2e-стэна проходит CORS.

**Headless Chromium:** WebGL2 доступен из коробки (SwiftShader, vendor WebKit) — дополнительные флаги не понадобились (проверено пробом).

### Что проверено (команды и результаты)

- `make e2e` — **15/15 passed** (10 старых + 5 viewer):
  - GLB рендерится (pixel-пробка `data-viewer-drawn="true"`: 9×9 центр кадра отличается от фона), инфо-панель показывает реальную геометрию тестового куба (24 вершины, 12 треугольников, 1 меш, 1 материал, 0 текстур, UV да);
  - `data-viewer-geometries` (`renderer.info.memory.geometries`) **не растёт** при уходе со страницы и возврате — GPU-ресурсы освобождены;
  - битый GLB → «Файл повреждён или не является корректным GLB.», без canvas и инфо-панели;
  - чужая модель → «Модель не найдена» (404, утечки нет);
  - `.stl` → «Просмотр 3D недоступен для формата .stl.» + «Скачать».
- Frontend: `npm test` — **48 passed** (19 baseline + 29 новых: glb-loader 13 (включая ~50 МБ GLB и блокировку внешних URI), model-info, scene-dispose, ViewerPage); `npm run lint` OK; `npm run format:check` OK; `npx tsc --noEmit` OK.
- `npm run build`: 663 модуля; `index` 314.32 КБ (gzip 98.96 КБ, +2 КБ к baseline — glue-код), `ViewerPage` 1008.08 КБ (gzip 270.80 КБ) — ленивый чанк.
- Монолит и Gateway в шаге не менялись: baseline 7 warnings / 49 gateway-тестов не тронуты.
- **Read-only субагент-ревьюер** (узкий скоп: внешние запросы из GLB/бандля, XSS, утечки, GPU-утечки, retry/abort): вердикт **«Можно сливать»**, блокирующих проблем нет. Подтверждено: внешний запрос из недоверенного GLB невозможен (`parse` + `setURLModifier` только `blob:`/`data:`; единственная сетевая точка — fetch presigned URL); drei — только `Grid`/`OrbitControls` (без сетевых запросов), в `dist/assets` нет ни одного CDN-домена, three.js только в ленивом чанке; XSS отсутствует (только React-text/attribute, фиксированные строки ошибок); GPU-ресурсы освобождаются, fetch abortится в cleanup; retry ровно один, abort не ошибка, race при смене id исключён `key={id}`. Из 4 не-блокирующих замечаний одно закрыто фикс-коммитом 6 (hang при пустом `downloadUrl`); остальные осознанно приняты: `preserveDrawingBuffer: true` — цена пиксель-пробы E2E (простая сцена, один canvas, overhead минимален; выключить в проде нельзя — E2E идёт на production-сборке), двойная пиковая память `readBody` при 500 МБ — допустимо при текущем лимите (TD-13), `readPixels` 9×9 в `SceneProbe` — один раз на сцену до первого «drawn»-кадра. Первый запуск ревьюера ушёл в 30-мин таймаут (локальная модель), возобновлён — отчёт дописан.

### Что НЕ сделано

- Прямая загрузка с прогрессом в библиотеке — 3c.4 (по плану).
- Draco/Meshopt-декодирование — осознанно (TD-26), локальная WASM не введена.
- Пуш ветки — gh-токен агента просрочен; пушит человек (как в 3c.2).
- `IMPLEMENTATION_PLAN.md` — gitignored, отчёт локальный (не коммитится).

### Риски

- three.js r187 глотает ошибки отдельных текстур: наблюдаемые гарантии «внешний URI не уходит в сеть» — «`<img>` не создаётся + `material.map === null`» (проверено тестом), а не «parse отклоняется».
- E2E-пробка `data-viewer-drawn` зависит от `preserveDrawingBuffer` + SwiftShader в headless Chromium: на другой CI-макшине (GPU-драйвер) поведение рендера может отличаться — при переносе в CI проверять.
- Ленивый чанк ~1 МБ (gzip 271 КБ) — интринсивный размер three.js + fiber + drei; оптимизация (tree-shaking drei, dynamic import Draco) — не в шаге.
- Пиковая память стриминга (`readBody`) — ×2 от размера файла (чанки собираются в массив, потом копируются в итоговый `Uint8Array`): при максимальном файле 500 МБ (TD-13) — допустимо; при увеличении лимита — переписать на однопроходное копирование (замечание ревьюера).
- Ревьюер на локальной модели медленный (в 3c.2 первый прогон ушёл в таймаут); этот шаг — узкий скоп + steer.

### Решения, ждущие подтверждения

1. **Модель доверия GLB (ADR 0014):** транспорт доверен (fetch presigned URL, выданного нашим API), содержимое недоверенно (parse с `LoadingManager`, пропускающим только `blob:`/`data:`). Внешние URI внутри GLB не порождают запросов.
2. **Draco/Meshopt не устанавливаются** — явное сообщение о неподдерживаемом сжатии + TD-26 (локальной WASM-копии декодеров в шаге нет, CDN запрещён).
3. **Один повтор со свежим presigned URL** при http/сеть-ошибке; abort при уходе со страницы не ошибка; второй сбой → сообщение.
4. **Отдельного размера-лимита вьюера нет** (максимум — upload монолита, 500 МБ); крупный файл ~51.5 МБ проверен unit-тестом.
5. **Не-GLB файлы (whitelist монолита: .stl/.obj/.step/.stp/.glb)** в вьюере — уведомление + «Скачать» (canvas не создаётся); документация whitelist в README/CURRENT_STATE.
6. **S3_CORS_ORIGINS расширен** на все origins SPA (8080/18080/5173/18090 × localhost/127.0.0.1) — точные origin, без `*`.
7. **WebGL-состояния:** нет WebGL → уведомление; потеря контекста → оверлей + «Перезагрузить сцену» (пересоздание Canvas).
8. **GPU-гигиена:** `disposeSceneObject` на unmount/смене модели; E2E проверяет `renderer.info.memory.geometries`.
9. **three.js — ленивый чанк** (React.lazy): login/library без three.js; `chunkSizeWarningLimit=1100` (интринсивный размер стека).
10. **Тестовые GLB/STL — в памяти** (`glbfactory.ts`), бинарных фикстур в репозитории нет.
11. **`preserveDrawingBuffer: true` включён постоянно** (замечание ревьюера): цена пиксель-пробы E2E (`data-viewer-drawn`); E2E идёт на production-сборке, поэтому выключить «в проде» нельзя без переработки пробы; для простой сцены на одном canvas overhead минимален.

### Вопросы к человеку

- Подтвердить решения 1–10 и слить `step/3c3-viewer` (пуш — человек).
- Дальше по плану Фазы 3: 3c.4 (загрузка с прогрессом) — по IMPLEMENTATION_PLAN.


---

## Отчёт: Подшаг 3c.4 — Временный экран загрузки GLB + единый лимит MAX_UPLOAD_BYTES (2026-11-24)

**Ветка:** `step/3c4-upload` (от актуального `main` с 3c.3, commit `26492be`), 7 коммитов:

1. **`fix(frontend): viewer — probe the first non-empty frame in-render, drop preserveDrawingBuffer`** — фикс 3c.3/решение 11: пиксель-проба (`data-viewer-drawn`) перенесена в кадр сразу после рендера (в первом непустом кадре), `preserveDrawingBuffer: true` убран — E2E на production-сборке проходит без флага.
2. **`feat(models): single upload limit MAX_UPLOAD_BYTES for gateway and monolith`** — одна переменная `MAX_UPLOAD_BYTES` (дефолт 100 MiB) читается Gateway и монолитом; body-лимиты монолита = `MAX_UPLOAD_BYTES + 1 MiB` (envelope-запас), app-level проверка `file.Length > MaxBytes` → `413 ProblemDetails`; E2E-стенд выставляет 32 MiB и открывает монолит напрямую (`compose.e2e.yml`, `E2E_MONOLITH_URL`) — тест «файл больше лимита → 413, минуя Gateway».
3. **`feat(models): glb magic-byte validation and GET /api/config`** — `ValidateGlbFile` (magic `glTF`, версия 2, длина заголовка ≥ 12 и ≤ размеру файла) на общем upload-эндпоинте до S3/БД → `400 ProblemDetails`; публичный `GET /api/config` (`maxUploadBytes` + `allowedUploadExtensions: [".glb"]`).
4. **`fix(gateway): add multipart envelope headroom to the request body limit`** — замечание собственного ревью: body-лимит Gateway стоял ровно в `MAX_UPLOAD_BYTES`, а лимит применяется ко всему multipart-телу (файл + boundary/headers) — файл ровно в лимит резался «голым» 413 Gateway; добавлен тот же +1 MiB запас, что у монолита.
5. **`feat(frontend): temporary spa upload panel for glb models`** — `UploadPanel` (кнопка + drag&drop, очередь до 2, XHR-прогресс, отмена/повтор, aria-live, имена — только текст), `upload-client.ts` (XHR: `upload.onprogress`, `abort`; 400 → detail без повтора, 401 → `/spa/login`, 413 → «превышен лимит», 429/5xx/сеть → повтор), `validate-upload.ts` (расширение/размер/пустота до сети, значения из `GET /api/config`), `config.ts` + перегенерированный `schema.ts`.
6. **`test(frontend): e2e upload scenarios and upload-limit edge cases`** — `e2e/upload.spec.ts` (7 сценариев), `library.spec.ts` (+ файл ровно в лимит через Gateway), `viewer.spec.ts` (битый файл — теперь header-valid GLB с мусорным JSON: обычный мусор сервер больше не принимает), `glbfactory.ts` (+ `buildHeaderValidCorruptGlb`, `buildExactSizeGlb`).
7. **`docs: adr 0015 (single upload limit + spa glb upload), readme, current state, td-27/28`** — ADR 0015, README (маршрут + `MAX_UPLOAD_BYTES`), CURRENT_STATE (унифицированный лимит, `/api/config`, экран загрузки), TECH_DEBT (TD-27 — подсказка «500 MB» в старом UI, TD-28 — временный multipart-экран).

### Что сделано

**Единый лимит (ADR 0015).** `MAX_UPLOAD_BYTES` (compose, дефолт `104857600` = 100 MiB) — единственный источник значения: Gateway (Kestrel + YARP-маршруты) и монолит (body-лимиты + `UploadOptions.MaxBytes`) читают одну переменную. На body-уровне оба края ставят `лимит + 1 MiB` (envelope: boundary/headers multipart-обёртки), на app-уровне монолит сравнивает `file.Length` с лимитом — он авторитетен: файл ровно в лимит принимается, файл выше — `413 ProblemDetails` `{"title":"File too large"}` (или «голый» 413 Gateway/монолита, если тело слишком большое). Старый хардкод 500 MiB в монолите удалён.

**GLB-валидация (сервер).** На общем `POST /api/files/upload` (SPA и старый Razor UI): для `.glb` проверяются первые 12 байт — magic `glTF`, версия 2 (LE uint32), длина контейнера ≥ 12 и ≤ `file.Length` (int32-чтение без переполнения, `long`-сравнение). Нарушение → `400 ProblemDetails` до любой записи в S3/БД. Битый `.glb` больше не попадает в библиотеку (до шага — 200 + «сирота»). Проверка только заголовка — осознанно (полная валидация — вьюер/processing, ADR 0014/0015).

**`GET /api/config`.** Публичный (без авторизации) эндпоинт: `{ "maxUploadBytes": <лимит>, "allowedUploadExtensions": [".glb"] }`. Лимит — тот же `UploadOptions.MaxBytes`; расширения — константа `ConfigApiController` (список SPA, не whitelist монолита). Осознанно не скрывается (подтверждено человеком).

**Экран загрузки SPA (временный, ADR 0015).** `/spa/library`: панель «Загрузка моделей» — кнопка + drag&drop, `accept` из конфига; очередь `UploadQueue` (до 2 в полёте, `useSyncExternalStore`), статусы: очередь → загрузка (прогресс 0–100%) → готово/отменено/ошибка; «Отменить» (очередь и полёт, `xhr.abort`), «Повторить» (только 429/5xx/сеть). Клиентская валидация (`validate-upload.ts`) — расширение, размер, пустой файл — **до сети**, значения из `GET /api/config` (кэш + `resetAppConfigCache`); сервер повторно проверяет и остаётся авторитетен. 2xx → «Готово» + `invalidateQueries(modelsListKey)` (карточка появляется сразу); 400 → `detail` сервера, без повтора; 401 → редирект `/spa/login`; 413 → «превышен лимит»; 429/5xx/сеть → повтор. Имена файлов — только React-text (XSS-проверено: `dangerouslySetInnerHTML`/`innerHTML` в `src`/`e2e` отсутствуют); aria-live на списке, input клавиатурно доступен.

**Отмена — без сирот.** Monolith: валидация → S3 `PutObject` → thumbnail → запись БД; `OperationCanceledException`/любая ошибка после записи объекта в S3 и до сохранения записи → `CleanupOrphanObjectsAsync` удаляет сироту (best-effort, лог). E2E проверяет: отмена на середине загрузки → «Отменено», модель в библиотеке не появляется (DB и S3 чисты).

**Фикс 3c.3 (решение 11).** Пиксель-проба `data-viewer-drawn` — в первом непустом кадре сразу после рендера (в `onFrameRendered`), `preserveDrawingBuffer: true` убран; E2E на production-сборке проходит без флага.

### Что проверено (команды и результаты)

- `make test` — монолит собирается (0 warnings), gateway-тесты **49/49 passed**.
- Frontend: `npm run lint` — чисто; `npm test` (vitest) — **12 файлов / 89 passed** (включая upload-client 10, validate-upload 12, upload-queue 13, UploadPanel 6); `npm run build` — OK (`tsc -b && vite build`); e2e-спецификации типизируются чисто.
- `make e2e` — **24/24 passed** (15 прежних + 7 upload + 2 лимита):
  - валидный GLB → карточка в библиотеке, «Открыть 3D»;
  - oversized → локальный отказ, запрос в сеть не уходит (intercept);
  - non-GLB → локальный отказ;
  - corrupt GLB (header-valid, мусор JSON) → серверный 400 `detail`, без «Повторить»;
  - отмена на середине → «Отменено», модель не появляется (DB/S3 чисты);
  - 2 файла в очереди — до 2 в полёте;
  - истёкшая сессия (401) → `/spa/login`;
  - монолит напрямую (минуя Gateway) → `413 ProblemDetails` `File too large`;
  - файл ровно в `MAX_UPLOAD_BYTES` через Gateway → 200 (envelope-запас, регресс-тест).

### Что НЕ сделано

- **Ревьюер-субагент**: запущен read-only, но ушёл в 30-мин таймаут без финального отчёта (по условию человека — «если не уложится в 10 минут, сделай ревью сам и отметь это в отчёте» — сделано: ревью выполнено мной самостоятельно, см. ниже).
- Пуш ветки — gh-токен агента просрочен; пушит человек (как в 3c.3).
- `IMPLEMENTATION_PLAN.md` — gitignored, отчёт локальный (не коммитится).

### Ревью (самостоятельно, субагент в таймауте)

- **XSS через имена файлов:** только React-text/attribute; `dangerouslySetInnerHTML`/`innerHTML` в `src/` и `e2e/` отсутствуют; SVG-thumbnail экранирует имя (`SecurityElement.Escape`).
- **Обход лимита:** client-чек не авторитетен (осознанно); сервер проверяет `file.Length > MaxBytes` (app) и body-лимиты (Kestrel/FormOptions); int32-длина GLB читается без переполнения, сравнение с `file.Length` (`long`). Файл ровно в лимит принимается на обоих краях (envelope), выше — 413.
- **Сироты при отмене:** `CleanupOrphanObjectsAsync` на `OperationCanceledException`/ошибке после S3-записи и до DB; E2E подтверждает чистоту DB/S3 после отмены.
- **Очередь:** concurrency=2 (гонка в `pump()` исключена `active`-счётчиком), retry только retryable, 401 → `onSessionExpired` один раз + редирект, `getItems()` возвращает стабильную ссылку между изменениями.
- **Конфиг/ошибки:** `GET /api/config` — только лимит + расширения (без PII/секретов); 413 Gateway — не-JSON (клиент не зависит от тела), 400/413 монолита — `ProblemDetails` (без S3-ключей/стектрейсов).
- **Легаси:** `home-dashboard.js` всё ещё ходит на `POST /api/files/upload`; GLB-валидация на нём тоже действует (осознанно); подсказка «500 MB» — TD-27 (косметика).
- **Замечание, закрыто коммитом 4:** body-лимит Gateway стоял ровно в `MAX_UPLOAD_BYTES` и резал файл ровно в лимит (multipart-тело крупнее файла) — добавлен +1 MiB запас (как у монолита) + регресс-тест E2E.

### Риски

- **Envelope-запас +1 MiB** — приближение: реальный multipart-овёрток меньше, но гарантировать его размер нельзя. До Fazy 5 (presigned, стриминг в S3) это допустимо (TD-28).
- **Временный экран:** multipart через монолит, тело в памяти (TD-13). Заменится presigned-флоу (ADR 0003) в Фазе 5; multipart-эндпоинт монолита и экран удалятся.
- **GLB-валидация — только заголовок:** содержимое дальше 12 байт не проверяется (лимиты полигонов, таймауты) — в зоне ответственности вьюера/processing (ADR 0014/0015).
- **Ревьюер на локальной модели медленный** (в 3c.3 и здесь — таймаут); ревью этого шага сделано главным агентом (read-only субагент без финального отчёта).

### Решения, ждущие подтверждения

1. **Единый лимит `MAX_UPLOAD_BYTES`** (дефолт 100 MiB) — одна переменная для Gateway и монолита; старый 500 MiB монолита удалён (ADR 0015).
2. **Envelope-запас +1 MiB** на body-уровне обоих краёв; app-level проверка монолита авторитетна; файл ровно в лимит принимается (регресс-тест E2E).
3. **Публичный `GET /api/config`** — раскрывает лимит и `[".glb"]` (не секрет, подтверждено).
4. **SPA принимает только `.glb`** (вьюер GLB-only, ADR 0014); whitelist монолита (.stl/.obj/.step/.stp/.glb) для старого UI не тронут; расширение списка — осознанно, вместе с поддержкой вьюера/обработки.
5. **GLB-валидация (magic/версия/длина) на общем upload-эндпоинте** — действует и на старом Razor UI; битый `.glb` теперь 400 (было 200 + сирота) — осознанное изменение поведения.
6. **Временный экран загрузки** (multipart, без новых серверных абстракций) — заменяется presigned в Фазе 5.
7. **Клиентская валидация — не авторитетна** (UX + экономия трафика); сервер — источник истины.
8. **Отмена — без сирот в DB/S3** (cleanup best-effort, лог); E2E проверяет чистоту.
9. **Фикс 3c.3/решение 11:** `preserveDrawingBuffer: true` убран, пиксель-проба в первом непустом кадре — E2E на production-сборке зелёный без флага.
10. **E2E-стенд:** лимит 32 MiB, монолит открыт напрямую (`E2E_MONOLITH_URL`) для теста 413 мимо Gateway.

### Вопросы к человеку

- Подтвердить решения 1–10 и слить `step/3c4-upload` (пуш — человек).
- Дальше по плану Фазы 3: 3d (зачистка) — **только по явной команде**, 3c.4 завершён.

---


---

## Отчёт: Подшаг 3c.5 — Сжатые GLB в вьюере: локальные декодеры Draco/Meshopt/KTX2 (2026-11-25)

**Ветка:** `step/3c5-compressed-glb` (от актуального `main` с 3c.4, commit `26492be`).

### Что сделано

**Локальные декодеры без CDN (ADR 0014 §2).** `scripts/sync-decoders.mjs` (npm hooks `predev`/`prebuild`) копирует из `node_modules/three@0.187.0`: `draco/gltf/draco_wasm_wrapper.js` + `draco_decoder.wasm` (glTF-сборка, не standalone) и `basis/basis_transcoder.{js,wasm}` в `public/assets/decoders/three-0.187.0/` (каталог gitignored, как `node_modules`-производный), и пишет `src/generated/decoder-version.ts` (коммитится — детерминирован). Путь с версией three = cache-busting: апгрейд three → новые ассеты, старый кэш не подхватится. nginx: `/assets/**` — immutable (уже было, ADR 0011), Gateway: `/assets/{**}` → frontend (уже было). Dev-сервер Vite отдаёт те же пути. **Проверено:** prod-стек (nginx+Gateway) отдаёт все 4 ассета с 200 и правильными размерами; Vite dev — то же.

**Ленивая установка декодеров.** `glb-loader.ts` перед парсингом читает контейнер и JSON (`glb-json.ts`: magic, версия, длина, chunk-типы, JSON — со всеми ошибками как `GlbLoadError('parse')`), считает `decoderRequirements` (по `KHR_draco_mesh_compression` / `EXT_meshopt_compression` / `KHR_texture_basisu` в `extensionsUsed`+`extensionsRequired`) и только при необходимости динамически импортирует `glb-decoders.ts` и вызывает `configureGlbLoader(manager, requirements)`. Обычный GLB чанк не получает (E2E/unit проверяют).

- **Draco:** `DRACOLoader` + `setDecoderPath` в **объектной** форме `{js, wasm}` на локальные `draco/gltf/*` — r187-специфика: объектная форма оставляет `dep_js = null` (чистый JS-fallback ~700 КБ не запрашивается; WebAssembly обязателен, иначе явная ошибка). `preload()` до декодирования, `dispose()` — завершение пула воркеров. (Устаревший `setDecoderConfig({type:'wasm'})` не используется — в r187 предупреждение об удалении в r194.)
- **Meshopt:** `meshopt_decoder.module.js` — wasm inline (base64) + Blob-URL воркеры; сетевых запросов нет. В three r187 `dispose` у пула нет → воркеры до перезагрузки страницы (**TD-29**).
- **KTX2:** `KTX2Loader` + `setTranscoderPath` на локальный `basis/`; `detectSupport()` требует renderer — вьюер создаёт одноразовый WebGL-контекст (паттерн `webgl.ts`), синхронно читает возможности (`extensions.has/get`, реальные GL-объекты для `getSupportedProfiles`) и сразу `loseContext()` (`probeKtx2Support` → `{probe, release}`).

**Доверие (ADR 0014 §1 расширен).** `createTrustedLoadingManager`: `blob:`/`data:` + локальный префикс `/assets/decoders/three-<версия>/` (строго с сегментом пути после префикса — сам префикс-«директория» не доверяется, `decoder-assets.test.ts`); всё остальное — отклонение до запроса. Запросы декодеров идут через тот же `LoadingManager` (FileLoader DRACOLoader/KTX2Loader), т.е. под тем же контролем.

**Диагностика и ошибки.**
- `unsupportedRequiredExtension`: `extensionsRequired` ∖ `SUPPORTED_GLTF_EXTENSIONS` → файл отклоняется **до** парсинга/декодирования, в сообщении — имя расширения (`kind: 'unsupported-extension'`). Список сверен со списком `GLTFLoader` r187 (в 3c.3-черновике были расхождения: убраны `KHR_gaussian_splatting`, `KHR_animation_pointer`, `KHR_materials_variants`, `EXT_materials_diffuse_roughness`; добавлен legacy `KHR_meshopt_compression`).
- `toGlbError`: parse-ошибка, сообщение которой совпадает с `/draco|meshopt|ktx2|basis/i` → `kind: 'compression'` (отдельно от повреждённого контейнера).
- Таймаут фазы декодирования `DECODE_TIMEOUT_MS = 60_000` (`viewer-config.ts`) — отдельно от времени скачивания (таймаута на скачивание нет, как и раньше); timeout/abort → `decode-timeout`/`aborted`; в `finally` `loadGlb` диспозит декодеры (Draco/KTX2-пулы; Meshopt — TD-29).
- `scripts/inspect-glb.mjs` (`npm run inspect:glb <файл>`) — без зависимостей (чистый Node): magic/версия/длина/чанки/JSON, `extensionsUsed/Required`, число вершин и треугольников (по accessors+indices), флаги draco/meshopt/ktx2 — для диагностики чужих/сломанных файлов без поднятия вьюера.

**Русские сообщения (ViewerPage).** `compression` — «Не удалось декодировать сжатые данные файла (Draco/Meshopt/KTX2). Файл повреждён.»; `unsupported-extension` — имя расширения из `detail`; `decode-timeout` — «Декодирование файла не завершилось за 60 с...».

**Тесты.**
- Unit (Vitest): `glb-json.test.ts` (10: magic/версия/длина/chunk-типы/JSON-оверран/битый JSON/не-объект), `decoder-requirements.test.ts` (11), `decoder-assets.test.ts` (3: формат URL, чужая версия, внешний URL с нашим префиксом), `glb-loader.test.ts` (+decoder-aware: отклонение до импорта чанка, установка именно нужных декодеров + dispose, draco-ошибка → `compression`, зависание → `decode-timeout` + dispose, abort, обычный GLB без установки), `ViewerPage.test.tsx` (+3 новых сообщения). Итого frontend **15 файлов / 124 теста**.
- Фикстуры: `src/test/gltf-fixture.ts` — Draco (780 Б), Meshopt (1272 Б), Meshopt+quant (1368 Б) кубы через `@gltf-transform` + `draco3dgltf` + `meshoptimizer` (dev-зависимости) — генерация в памяти, бинарных файлов в репо нет. Draco-куб декодируется в **8 уникальных вершин** (Draco сваривает 24 копии углов) при тех же 12 треугольниках; Meshopt — 24/12.
- E2E `e2e/compressed-glb.spec.ts` (5): Draco — рендер + 8/12/1 в инфо-панели + запросы `draco_wasm_wrapper.js`/`draco_decoder.wasm` только с origin SPA; Meshopt — 24/12/1, запросов к `/assets/decoders/` нет (inline); Meshopt+quant — 24/12/1; Draco-сцена не утекает (счётчик geometries при перемонтировании); неподдерживаемое расширение (JSON-only GLB `FOO_not_supported`) — сообщение с именем, canvas не создаётся, декодер не запрашивался. В каждом тесте — глобальная проверка: **нет запросов к чужим origin** (допустимы только origin SPA и presigned S3).

### Что проверено (команды и результаты)

- `npm run lint` (frontend) — чисто (добавлены ignores: `public/` — сгенерированные копии декодеров; `scripts/**.mjs` — Node-глобалы).
- `npm test` (vitest) — **15 файлов / 124 passed**.
- `npm run build` — OK (`tsc -b && vite build`); в `dist/` ассеты декодеров под `dist/assets/decoders/three-0.187.0/` (nginx) + декоративные `new URL`-пути DRACOLoader (TD-30).
- `make test` — монолит 0 warnings, gateway **49/49 passed** (серверная часть шагом не менялась — регресс-проверка).
- `make e2e` (полный прогон, стенд `3dpaint-e2e`) — **28/28 passed** (23 прежних + 5 новых).
- Prod-стек: `GET /assets/decoders/three-0.187.0/{draco/*,basis/*}` через Gateway — 200 + правильные размеры; SPA-fallback `/spa/models/x` — 200. Vite dev (5199): те же пути — 200.
- `inspect-glb.mjs` прогнан по всем трём фикстурам (8/24/24 вершин, 12 треугольников, флаги meshopt/ktx2 корректны); Draco-фикстура дополнительно декодирована напрямую `draco3dgltf` (8 точек, 12 граней, позиции/индексы совпадают с эталоном).

### Что НЕ сделано

- КTX2-модель в E2E нет: в headless-окружении и генераторах нет KTX2-энкодера (BasisU) — покрытие KTX2: unit-тесты (requirements/assets) + локальность пути транскодера + `detectSupport`-проба; E2E-проверка появится, если в репо появится KTX2-фикстура (не в шаге).
- Пуш ветки — делает человек (как в 3c.3/3c.4).
- `IMPLEMENTATION_PLAN.md` — gitignored, отчёт локальный.
- Ревью-субагент не запускался (по условию человека субагенты в этом шаге не используются; ревью — ниже, самостоятельно).

### Ревью (самостоятельно)

- **Доверие:** допущение до сети теперь только `blob:`/`data:` + `/assets/decoders/three-0.187.0/<сегмент>`; префикс-«директория» и чужие версии не доверяются (тесты). Внешние URI из GLB-JSON по-прежнему отклоняются до запроса.
- **Утечки:** Draco/KTX2-пулы диспозятся в `finally` `loadGlb` (успех/ошибка/таймаут/abort — E2E-счётчик geometries стабилен, unit-мок проверяет вызов dispose); Meshopt — ограничение three r187 (TD-29, воркеры CPU-only).
- **Память/GPU:** `probeKtx2Support` — один WebGL-контекст, `loseContext()` сразу после синхронного `detectSupport`; canvas-элемент не прикрепляется к DOM.
- **Список расширений:** `SUPPORTED_GLTF_EXTENSIONS` сверен с константой `GLTFLoader` r187 построчно (включая legacy `KHR_meshopt_compression`).
- **Сборка:** `public/assets/decoders/` gitignored и не линтится (eslint ignore `public/`); `src/generated/decoder-version.ts` коммитится; `.dockerignore` не мешает (декордеры строятся в контейнере `prebuild`-hook'ом после `npm ci`).
- **Vite-артефакт:** `new URL(..., import.meta.url)` в `DRACOLoader.js` даёт ~1.2 МБ мёртвых ассетов в `dist/assets/` — задокументировано (ADR 0014, TD-30).

### Риски

- **three r187 — единственный проверенный вариант** декодеров: при апгрейде three `sync-decoders.mjs` перескопирует ассеты в новую версию-папку, но API декодеров (`setDecoderPath`-объект, `detectSupport`) нужно будет сверить с changelog (ADR 0014 §2 фиксирует текущее поведение).
- **Meshopt-воркеры** не терминируются (TD-29) — до перезагрузки страницы; CPU-only, GPU не держат.
- **Таймаут 60 с** — эвристика: очень медленные декодирования на слабом железе возможны; константа в `viewer-config.ts`, меняется одной строкой.

### Решения (на подтверждение)

1. **Локальные копии декодеров** из `node_modules/three` в `public/assets/decoders/three-<версию>/` (gitignored), генерация — `predev`/`prebuild`; версия three в URL (cache-busting). CDN/сторонние origin исключены (AGENTS.md, ADR 0014).
2. **Ленивый чанк декодеров** — только при `KHR_draco_mesh_compression` / `EXT_meshopt_compression` / `KHR_texture_basisu` в JSON файла; обычный GLB без чанка.
3. **Draco — только WASM** (объектная `setDecoderPath`, `dep_js = null`): без WebAssembly — явная ошибка, без ~700 КБ JS-fallback.
4. **KTX2-проба** через одноразовый WebGL-контекст с немедленным `loseContext()` (renderer к моменту выбора декодера ещё не существует).
5. **Отклонение до парсинга** по `extensionsRequired` (с именем в сообщении); список = `GLTFLoader` r187.
6. **`compression` — отдельный kind** от `parse` (сбой сжатых данных ≠ битый контейнер); таймаут декодирования 60 с отдельно от скачивания; декодеры диспозятся в `finally`.
7. **`inspect-glb.mjs`** — dev-инструмент без зависимостей (`npm run inspect:glb`).
8. **Фикстуры в памяти** (`@gltf-transform`/`draco3dgltf`/`meshoptimizer` как dev-зависимости), бинарных GLB в репо нет.
9. **TD-26 закрыт; TD-29** (Meshopt-воркеры без dispose в r187) **и TD-30** (мёртвые `new URL`-ассеты DRACOLoader в dist) открыты.

### Вопросы к человеку

- Подтвердить решения 1–9 и слить `step/3c5-compressed-glb` (пуш — человек).
- Дальше по плану Фазы 3: 3d (зачистка) — **только по явной команде**, 3c.5 завершён.


---

## Отчёт: Шаг H — Caddy TLS-контур (LAN и production), ADR 0016 (2026-11-25)

Ветка: `step/https-lan` (создана с `main` после слияния 3c.5).

### Что сделано

- **`infra/compose.https.yml`** (новый): сервис `caddy` (профиль `https`), образ
  `caddy:2.11.9-alpine` (тег закреплён), entrypoint генерирует Caddyfile, том
  `caddydata` (CA стабильно между пересозданиями контейнера), порты только
  Caddy: `${BIND_ADDR:-127.0.0.1}:${HTTP_PORT:-80}:${HTTPS_PORT:-443}:${S3_HTTPS_PORT:-9443}`;
  Caddy закреплён за `ipv4_address: 172.28.0.10`; `gateway.KNOWN_PROXIES: 172.28.0.10`.
- **`infra/caddy/entrypoint.sh`** (новый): генерация Caddyfile из
  `MAIN_HOST`/`S3_HOST`/`TLS_MODE`/`ACME_EMAIL`. `lan`: `tls internal`, без HSTS,
  сайт `:443` → gateway:8080, S3 `:9443` → storage:9000 (Host/path сохранены —
  SigV4 не ломается). `prod`: Let's Encrypt (HTTP-01 на `:80`), HSTS
  `max-age=63072000; includeSubDomains`, оба сайта на `:443` (SNI).
- **`infra/compose.yml`**: `app-network` закреплена за `172.28.0.0/16` (ipam) —
  IP контейнеров предсказуемы для `KNOWN_PROXIES`; Gateway — только loopback
  (локальная недокоммиченная правка `0.0.0.0` **отклонена и не коммитилась**).
- **`Makefile`**: `BIND_ADDR`, `make up-https` / `make down-https`,
  `make e2e-https` (одноразовый стенд `3dpaint-e2e-https`: полный Playwright-прогон
  через Caddy, CA копируется из контейнера, teardown с томами).
- **`frontend/playwright.config.ts`**: `E2E_CUSTOM_CA` — список PEM (через запятую)
  → `--ignore-certificate-errors-spki-list` (SHA-256 SPKI). Caddy предъявляет
  [leaf, intermediate], root не отправляется — в список идёт intermediate.
- **`frontend/e2e/https-viewer.spec.ts`** (новый): проскипится без
  `E2E_S3_HTTPS_URL` (plain `make e2e` не тронут). Проверяет: HSTS в lan-режиме
  **отсутствует**; Draco-куб реально рендерится (8 вершин/12 треугольников,
  `data-viewer-drawn`); декодеры — только с origin сайта (`/assets/decoders/**`,
  https, без CDN); presigned S3 — только `https://`; в консоли нет
  mixed-content/CORS/cert-ошибок.
- **`frontend/e2e/helpers.ts` + `compressed-glb.spec.ts`**: общие viewer-хелперы
  (`uploadGlbBuffer`, `openViewer`, `waitForDrawn`, `infoRow`, `trackRequests`,
  `expectOnlyLocalRequests`) вынесены из compressed-glb.spec.ts — дублирования нет.
- **Gateway (два найденных дефекта):**
  1. `Middleware/ClientKeyResolver.cs`: Kestrel на .NET 10 представляет IPv4-пиров
     как IPv4-mapped IPv6 (`::ffff:172.28.0.10`); точное `IPAddress`/`List.Contains`
     не считало их равными — `KNOWN_PROXIES` молча не работал. Добавлена
     канонизация `ToCanonical` (mapped → `MapToIPv4`) в конструкторе, при
     сопоставлении peer, в обходе XFF и в fallback-ключе. 4 регрессионных теста.
  2. `Middleware/SlidingWindowCounter.cs`: дефолтный clock
     `Environment.TickCount64` (мс) использовался как ticks (100 нс) — окно «60 с»
     было ~7 дней, на хостах с меньшим аптаймом бакет залипал в 429 до рестарта
     (live-симптом: `Retry-After: 60` не снимался часами). Исправлено:
     `× TimeSpan.TicksPerMillisecond` + тест с реальными часами.
- **Документы:** ADR 0016 (новый); README (раздел «Доступ по сети»: `make up-https`,
  `BIND_ADDR`, режимы TLS, установка корневого сертификата на Linux/macOS/Windows/
  Android/iOS, production, `make e2e-https`); ARCHITECTURE.md (§8, §10, таблица
  решений — строка 0016); CURRENT_STATE.md (§10 чек-лист, §11.5 абзац шага H);
  `infra/env/.env.example` (секция HTTPS/LAN).

### Что проверено (команды и результат)

- `docker compose -f infra/compose.yml -f infra/compose.e2e.yml config -q` → OK;
  с `-f infra/compose.https.yml --profile https` → OK.
- Gateway: `docker run --rm -v … -w services/gateway/tests mcr.microsoft.com/dotnet/sdk:10.0 dotnet test` →
  **54/54** (было 49; +4 mapped-адреса, +1 clock).
- Frontend: `npm run lint` → чисто; `npm test` → **124 passed**; `npm run build` → OK.
- `make e2e-https` → **30 passed (19.0s), exit 0** (включая `https-viewer.spec.ts`:
  Draco-куб по HTTPS, декодеры с origin сайта, S3 только https, без mixed-content,
  HSTS отсутствует в lan-режиме).
- `make e2e` (plain HTTP) → **29 passed + 1 skipped** (https-спека проскипится), exit 0.
- Live-проверки на стенде (`BIND_ADDR=127.0.0.1`, `TLS_MODE=lan`):
  - наружу опубликованы только порты Caddy; `https://localhost:18443/health/ready` → 200;
  - регистрация → загрузка GLB → presigned URL `https://localhost:19443/userdata/...`
    → скачивание 200, байты совпадают; CORS-заголовки SeaweedFS на S3-ответе корректны;
  - rate limit (лимит 3): через Caddy 3×403 + 429, ключ в логе `172.28.0.1` (реальный
    клиент, а не IP Caddy); поддельный `X-Forwarded-For: 9.9.9.9` от хоста **игнорируется**
    (ключ остаётся `172.28.0.1`); после 65 с окно **открывается** (запрос проходит).

### Что НЕ сделано

- Prod-режим (Let's Encrypt) не прогонялся live — нужен публичный домен; проверены
  только генерация Caddyfile и логика entrypoint.
- Часть «открыть модель из Razor UI» (п.4 исходного запроса) — отменена человеком.
- Локальная правка `infra/compose.yml` (`0.0.0.0` для Gateway) не коммитилась и
  отброшена: наружная видимость — только Caddy (если нужен LAN-доступ —
  `BIND_ADDR=<ip-машины>` + `make up-https`, см. README).
- Кэширование presigned-URL и оптимизации — вне шага.
- Субагенты не использовались (запрещено в задаче).

### Риски

- **Фиксированный IP Caddy (172.28.0.10) жёстко связан с `KNOWN_PROXIES`** —
  смена адреса без обновления env Gateway сломает rate limiting по XFF
  (подсказки-комментарии в обоих compose-файлах).
- **Caddy-CA в lan-режиме** доверен только тем клиентам, кто поставил корневой
  сертификат (инструкция в README); сертификат покрывает только `MAIN_HOST`.
- **Внутренний сертификат живёт 100 часов** — Caddy обновляет сам; корень стабилен
  (том `caddydata`), на клиентах это не отражается.
- Prod-HSTS + Let's Encrypt не проверены live (см. «Не сделано»).

### Решения (на подтверждение)

1. **Caddy 2.11.9-alpine** (закреплённый тег) — единственный наружный TLS-контур;
   наружу публикуются только его порты на `BIND_ADDR` (дефолт 127.0.0.1);
   Gateway и S3 остаются loopback-only.
2. **`TLS_MODE=lan` по умолчанию** (`tls internal`, без HSTS); **`prod`** —
   Let's Encrypt + HSTS (`max-age=63072000; includeSubDomains`); S3 в prod на
   `:443` по SNI, в lan — отдельный `S3_HTTPS_PORT` (9443).
3. **CA в именованном томе `caddydata`** — корневой сертификат стабилен между
   пересозданиями контейнера; клиенты ставят его один раз (README).
4. **Доверенный прокси — точный IP Caddy `172.28.0.10`** (апп-сеть закреплена за
   `172.28.0.0/16`), не подсеть: хост через bridge `172.28.0.1` не может
   подделывать ключ rate limiting; порт Gateway наружу не опубликован.
5. **Исправлен латентный дефект часов rate limiting** (`SlidingWindowCounter`:
   мс→ticks) и **IPv4-mapped-канонизация** в `TrustedProxyClientKeyResolver`
   (Kestrel/.NET 10) — оба с регрессионными тестами; Gateway-тесты 49 → 54.
6. **`make e2e-https`** — одноразовый стенд, полный прогон через Caddy; доверие
   CA без установки в хост: Chromium — SPKI-список (intermediate — он в
   предъявляемой цепочке), Node — `NODE_EXTRA_CA_CERTS` (root); после прогона
   стенд и тома удаляются.
7. **`make e2e` (plain HTTP) не тронут** — https-спека проскипится без
   `E2E_S3_HTTPS_URL`.
8. **Отклонена** локальная правка Gateway на `0.0.0.0`: LAN-доступ — через Caddy
   и `BIND_ADDR`, не прямым HTTP-портом Gateway.

### Вопросы к человеку

- Подтвердить решения 1–8 и слить `step/https-lan` (пуш — человек).
- Дальше по плану: 3d (зачистка) — **только по явной команде**; шаг H завершён.

---


---

## Отчёт: Подшаг 3d.0 — Смоук-сьюит «после зачистки» + проверка production-стэка (2026-11-25)

Ветка: `step/3d0-smoke-baseline`. Задача: до удаления Razor зафиксировать, что именно должно работать после зачистки (смоук-сьюит), и добавить автоматическую проверку production-профиля стека. **Никакого кода приложения не изменялось** — только инфраструктурный скрипт, Makefile-таргет и документация.

### Сделано
- `infra/check-prod-stack.sh` (исполняемый) — проверка production-профиля (`infra/compose.yml` + `infra/compose.https.yml`, profile `https`) через `docker compose config --format json` + `jq`:
  1. **Порты:** наружу (non-loopback `host_ip`) публикуется только Caddy, и каждый наружный порт Caddy сидит на `BIND_ADDR`; Gateway/SeaweedFS остаются loopback-only.
  2. **Монолит:** сервис `web` не публикует портов в production-профиле (единственное исключение — e2e-стенд `infra/compose.e2e.yml`, где порт монолита допустим).
  3. **Dev-origin:** в `PUBLIC_ORIGIN` и `S3_CORS_ORIGINS` нет портов Vite `5173` и e2e `18090`.
  4. **`TLS_MODE=prod`:** в `PUBLIC_ORIGIN` и `S3_CORS_ORIGINS` нет `localhost`, `127.0.0.1`, `http://` — скрипт **падает** при их наличии.
  - Пустое значение флага (`--s3-origin ""`) = «не переопределять, взять дефолт compose» — так ловится утечка dev/localhost-origin из дефолтов (дефолт `S3_CORS_ORIGINS` в `compose.yml` содержит dev-origins, поэтому в проде переменную обязаны выставить явно).
- `Makefile`: таргет `check-prod` (по умолчанию `--tls prod`; параметры — `CHECK_PROD_ARGS="..."`).
- `docs/CURRENT_STATE.md` §12 — смоук-сьюит «после зачистки»: как прогонять (включая `make e2e-https`), таблица «сценарий → как проверяется» (18 сценариев) и таблица «сценарии, уходящие вместе с Razor» (7 позиций + примечание, что JSON-эндпоинты живут — их ест SPA).
- `IMPLEMENTATION_PLAN.md`: раздел 3d разбит на 3d.0/3d.1/3d.2, 3d.0 отмечен `[x]`.

### Проверено (команда → результат)
- `make check-prod` (prod, чистые origins, `BIND_ADDR=0.0.0.0`) → **PASS** (наружу только Caddy 80/443/9443 на 0.0.0.0, монолит без портов, no dev-origin, no localhost/http).
- `./infra/check-prod-stack.sh --origin http://localhost:8080 --tls prod` → **FAIL** (ловит `localhost` + `http://`).
- `./infra/check-prod-stack.sh --s3-origin "https://3dpaint.example.com,http://10.0.0.5:9000" --tls prod` → **FAIL** (ловит `http://`).
- `./infra/check-prod-stack.sh --s3-origin "" --tls prod` → **FAIL** (дефолт compose утекает dev-origin 5173/18090 + localhost/http) — ожидаемое поведение: в проде `S3_CORS_ORIGINS` должны выставить явно.
- `./infra/check-prod-stack.sh --bind 192.168.1.100 --origin https://3dpaint.lan ... --tls lan` → **PASS** (lan: localhost-проверка не применяется).
- `./infra/check-prod-stack.sh --bind 127.0.0.1 --tls prod` → **PASS** (loopback: наружных портов нет).
- `docker compose ... config --format json` по e2e-стенду → `web.ports = [18081]` (порт монолита есть **только** в e2e-стенде, в production-профиле — нет).

### Не сделано / отложено
- Кодовые изменения `/` → `/spa/`, удаление `ApiCheck`, навигация и скриншоты — это **3d.1** (отдельная ветка/отчёт).
- Удаление Razor/`wwwroot` — это **3d.2** (только по явной команде).
- В смоук-сьюит не включены сценарии, требующие прод-домена и Let's Encrypt (проверяется только конфигурация, не реальный ACME-хендшейк).

### Риски и замечания
- `check-prod-stack.sh` требует `docker` + `jq`; в CI их наличие — precondition (как и для `make e2e`).
- Скрипт проверяет **конфигурацию** (resolved `docker compose config`), а не живой запуск: он гарантирует, что «в проде наружу только Caddy и нет dev/localhost-origin», но не поднимает стек. Живой прогон — `make e2e` / `make e2e-https`.
- Дефолт `S3_CORS_ORIGINS` в `compose.yml` намеренно содержит dev-origins (удобно для `make up`); в проде его обязаны переопределить — `check-prod` на это давит.

### Решения (на подтверждение)
1. **Смоук-сьюит = `make up` + `make check-prod` + `make e2e` + `make e2e-https` + `npm run lint && npm test && npm run build` + сборка монолита + `make test`.** `make e2e-https` — обязательная часть (по условию 3d.0).
2. **`check-prod-stack.sh` живёт в `infra/`** (рядом с compose-файлами), таргет — `make check-prod`; параметры — `CHECK_PROD_ARGS`.
3. **Критерий «наружу»:** `host_ip` вне `{127.0.0.1, ::1, localhost}` (пустое/`0.0.0.0`/LAN-IP считаются наружными). Только Caddy может публиковать наружу.
4. **Dev-origin = порты `5173` (Vite) и `18090` (e2e)** — запрещены в production-origins.
5. **`TLS_MODE=prod`:** запрет `localhost`/`127.0.0.1`/`http://` в `PUBLIC_ORIGIN` и `S3_CORS_ORIGINS`; в `lan`-режиме запрет не применяется (e2e-стенд работает на `https://localhost:18443`).

### Вопросы к человеку
- Подтвердить решения 1–5 и слить `step/3d0-smoke-baseline` (пуш — человек).
- Дальше: **3d.1** (отдельная ветка/отчёт). 3d.2 — только по явной команде.

---


---

## Отчёт: Подшаг 3d.1 — Редирект `/` → `/spa/`, удаление `ApiCheck`, навигация, скриншоты (2026-11-25)

Ветка: `step/3d1-spa-root-redirect` (создана от `step/3d0-smoke-baseline`). Задача: редирект корня на SPA с сохранением origin через Caddy, убрать заглушку «Проверить /api», проверить корневой роутинг SPA через `/api/me` и клиентскую навигацию, снять headless-скриншоты через HTTPS-стенд. **Razor и `wwwroot/lib` не тронуты** — это 3d.2.

### Сделано
- **Gateway — `RootRedirectMiddleware`** (`services/gateway/Middleware/RootRedirectMiddleware.cs`): точный корень `/` для `GET`/`HEAD` → `302 Found` с **относительным** `Location: /spa/` (константа `SpaRootPath`). Никакого собственного абсолютного URL (схема/хост/порт не конструируются): браузер и Caddy резолвят относительный `Location` относительно текущего origin, поэтому нестандартный https-порт сохраняется без знания Gateway'ем публичного адреса (ADR 0016). `POST /` (и прочие небезопасные методы) **не** редиректится — уходит на монолит (корень — страница, не API).
- **Gateway — `Program.cs`**: `RootRedirectMiddleware` зарегистрирован после `OriginCheckMiddleware` и **до** любого `Map*` (health + reverse proxy), чтобы сработать до того, как catch-all пробросит `/` на Razor-корень монолита.
- **Frontend — удаление `ApiCheck`**: удалены `features/api-check/{ApiCheck.tsx,ApiCheck.test.tsx}`, импорт и `<ApiCheck />` из `LibraryPage.tsx`, CSS `.api-check*` из `index.css`. Эндпоинт `/api/health` **оставлен** (его ездят health-проверки и смоук-сьюит).
- **E2E — редирект и роутинг**:
  - `e2e/root-redirect.spec.ts` (новый): `GET /` → браузер оказывается в SPA; гость (без cookie) через `/api/me` (401) попадает на `/spa/login`.
  - `e2e/https-viewer.spec.ts`: добавлен тест «root redirect preserves the https origin and non-standard port» — после `GET /` финальный origin == origin стенда, схема `https:`, порт == нестандартный порт (18443). Пропускается вне HTTPS-стенда (file-level `test.skip`).
  - `e2e/viewer.spec.ts`: добавлен тест «library ↔ viewer navigation is client-side (no full page reload)» — маркер на `window.__spa_nav_marker` переживает переход «Библиотека → Вьюер → Библиотека» (pushState), что доказывает SPA-роутинг без полной перезагрузки.
- **Gateway-тесты** (`tests/Gateway.Tests.cs`): 4 новых (GET/HEAD → 302 + относительный `Location`, `POST /` → монолит, `/spa/` → frontend без редиректа); существующие тесты, использовавшие `GET /` для проверки прокси, переведены на `/legacy`. Хелпер `CreateNoRedirectClient` (клиент без авто-follow, чтобы видеть сам 302).
- **Скриншоты** через HTTPS-стенд (Caddy, внутренний CA): `docs/screenshots/3d1-{login,library,viewer}.png` (1280×800) и `3d1-{login,library,viewer}-mobile.png` (390×844); вьюер — со сжатой (Draco) моделью из генератора.
- `docs/CURRENT_STATE.md` — обновлено состояние 3d.1 (см. раздел).

### Проверено (команда → результат)
- `dotnet test` (Gateway, через `mcr.microsoft.com/dotnet/sdk:10.0`, из `services/gateway/tests`) → **Passed! 58/58** (0 failed).
- `cd frontend && npm run lint` → **чисто** (0 ошибок).
- `cd frontend && npm test` → **Test Files 14 passed, Tests 122 passed** (после удаления тестов `ApiCheck`).
- `cd frontend && npm run build` → **успешно** (dist собран, декодеры на месте).
- `make e2e` → **31 passed + 2 skipped** (2 https-теста корректно пропущены вне https-стенда; редирект-гость и навигация — зелёные).
- `make e2e-https` → **33 passed** (включая «root redirect preserves the https origin and non-standard port» и Draco-вьюер через https).
- `make check-prod` → **PASS** (инфраструктура 3d.0 не тронута, перепроверено).
- Скриншоты: 6 PNG, размеры 1280×800 / 390×844; вьюер содержит отрендеренную 3D-сцену (539–1237 distinct sampled colors — не пустой кадр).

### Не сделано / отложено
- Удаление Razor Views / MVC-контроллеров / `wwwroot/lib` — это **3d.2** (только по явной команде).
- `POST /` на корень намеренно уходит на монолит (не редирект): корень — страница, не API. Если в будущем появится `POST /`-API, редирект-логика не заденет его.

### Риски и замечания
- `WebApplicationFactory.CreateClient()` авто-follow-ит редиректы: тесты на 302 используют `CreateNoRedirectClient` (`factory.Server.CreateHandler()` + `BaseAddress`). Без этого ассерция видела бы финальный `200` с `/spa/`, а не `302`.
- После API-загрузки (`uploadGlbBuffer`) список библиотеки не перечитывается сам: в навигационном тесте список перечитывается одним `page.goto('/spa/library')` **до** установки маркера (это setup — полная загрузка), сами client-side-переходы проверяются после.
- `test.skip(condition, ...)` в опциях отдельного теста (`{ skip: ... }`) Playwright **игнорирует** — https-ассерция поэтому вынесена в `https-viewer.spec.ts` с file-level `test.skip` (установленный паттерн в проекте).
- root-owned `obj`/`bin` в `services/gateway` после Docker-сборки — очищены через Docker (не коммитятся).

### Решения (на подтверждение)
1. **Редирект — только относительный `Location: /spa/` + `302`**, без конструирования абсолютного URL; точный корень `/`, только `GET`/`HEAD`; `POST /` → монолит. (По условию 3d.1 + ADR 0016.)
2. **Middleware зарегистрирован до `Map*`** (после `OriginCheckMiddleware`), чтобы сработать до catch-all-проброса `/` на Razor-корень.
3. **`ApiCheck` удалён полностью** (компонент + тест + CSS + импорт); `/api/health` сохранён.
4. **https-ассерция origin** живёт в `https-viewer.spec.ts` (file-level skip) — https-специфичные проверки не тащить в общие спеки.
5. **Скриншоты коммитятся в `docs/screenshots/`** (как и предыдущие); временный скрипт-скриншоты после съёмки удалён.

### Вопросы к человеку
- Подтвердить решения 1–5 и слить `step/3d1-spa-root-redirect` (пуш — человек).
- Дальше: **3d.2** (удаление Razor/`wwwroot`) — **только по явной команде**. Не начинаю сам.

---


---

## Отчёт: Подшаг 3c.7b-1 — P1 токены + P2/P3 вход/регистрация (flip) (2026-12-02)

Ветка: `step/3c7b1-tokens-auth`. На момент старта `main` уже содержал 5.5, 3c.6, 5.4b (TD-38, commit `1a15336`), 5.4c, 3c.7a — блокер снят. Ветка содержит ранее созданные коммиты `00fdea1`/`03da3c5`/`435ed49`/`de4c007` (TD-39, TD-40, гейтинг канонических скриншотов — не часть этого шага). Коммиты шага: `c3af7d3` (feat), `6f687b4` (test), `9b78aba` (docs), `a504b5c` (screenshots), `676fa3a` (e2e-стенд).

### Сделано
- **Q5 — один экран с переворотом**: `features/auth/AuthPage.tsx` (+`auth.css`, `AuthPage.test.tsx`) рендерит и `/spa/login`, и `/spa/register` — две грани одной glass-карты. Адрес синхронен стороне через `history.pushState`; прямой заход — без анимации; «Назад» — переворот обратно. Скрытая грань: `inert` + `aria-hidden` (Tab — только по видимой стороне); фокус — на первом поле видимой стороны; `aria-live` — объявление смены стороны. Reduced-motion — crossfade без вращения. Механика flip — прототип ДО вёрстки: `docs/design/FLIP_PROTOTYPE.md` (blur на неподвижной подложке — без «мигания» размытия в Chromium; `backface-visibility: hidden` + `-webkit-`; `perspective` контейнера; высота без прыжка; длительность/easing из legacy CSS).
- **P1 токены**: скоупированные `--auth-*` в `styles/tokens.css` (старый дизайн — источник истины для auth; глобальные токены 3c.6 не тронуты — остальные экраны не меняются до P4).
- **P2/P3 вёрстка**: split 60/40, бренд + hero, floating labels, градиентные кнопки с shimmer, неоновые лампы (в blur-бюджете ADR 0022), область-заглушка под будущую 3D-сцену (3c.7b-4), mobile 390px без оверфлоу, контролы ≥ 44 px.
- **Q3**: Montserrat удалён, только Inter (`--font-display: Inter`), woff2 155.7 → 93.7 kB.
- **Q4**: мёртвые заглушки legacy не перенесены; соц-кнопки G/GH/D — disabled «Скоро», вне Tab-порядка; axe `label-content-name-mismatch` закрыт скобками полного бренда в `aria-label` (`GH (GitHub) — скоро` — axe убирает parentheticals перед сравнением токенов, SR слышит полный бренд).
- **Q1**: `docs/design/ASSETS.md` — реестр ассетов: `auth-object.glb` — собственный ассет проекта, подтверждено владельцем (2026-12-01), состав блока glTF; оптимизация ≤ ~300 KB — в 3c.7b-4.
- **Q2 (пересмотрено)**: `PORT_PLAN.md` §4.1 — спецификация адаптивного менеджера качества для 3c.7b-4 (на ≤768px live-сцена **по умолчанию**; FPS-прогрев 1 c / скользящее среднее ~2 c; <40 fps → DPR 1; <24 fps → static до сессии; getBattery ≤15% и не заряжается → static; saveData; reduced-motion → static; hidden → пауза; тумблер «Эффекты» auto/on/off + localStorage try/catch; unit-тесты на подменяемых часах/FPS). Проверено по актуальным докам: **стабильного Web-API «режим энергосбережения» нет** (только explainer w3c/battery#9, не реализован) — основной сигнал: FPS.
- **ADR 0022** — поправка 3c.7b-1 (Inter-only, `--auth-*`, blur-бюджет: ≤ 2 статических / ≤ 1 анимированного backdrop-filter-слоя; 3D-сцена не под blur).
- **E2E-стенд (обнаруженный дефект стенда, не кода)**: полный `make e2e` падал (26 failed). Корень: окно rate-limit Gateway — **одно скользящее окно на клиента, общее для login/register/refresh** (ADR 0011 §6.3 — осознанная механика: путь только выбирает лимит). Сьюит теперь шлёт ~160 auth-запросов за прогон (89 авто-refresh SPA на неавторизованных страницах + 66 login/register), что пробило `RATE_LIMIT_REQUESTS_PER_MINUTE=100`: поздние тесты получали 429 на register и застревали на `/spa/register`; `session.spec.ts` (все refresh должны быть 401) получал 429. Фикс — `COMPOSE_E2E`: оба лимита = 1000/мин (byte-identical значениям https-стенда из TD-38/5.4b, `1a15336`). Контракт `session.spec.ts` (401 без rt) не ослаблялся.

### Проверено (команда → результат)
| Команда | Результат |
|---|---|
| `cd frontend && npm run lint` | 0 ошибок |
| `cd frontend && npm test` | 15 файлов / 152 теста passed |
| `cd frontend && npm run build` | ✓; Montserrat в `dist/assets` — 0 файлов; woff2 итого 93.7 kB; index JS 328 kB / CSS 24 kB (raw) |
| `make screenshots` | 10 passed; canonical `3c6-*` перегенерированы, добавлен `3c6-login-flip-mid-desktop.png` |
| `make e2e` (после фикса лимитов) | **70 passed, 2 skipped (https/short — вне дефолтного прогона), 0 failed** |
| `make -n e2e` | env-расширение `COMPOSE_E2E` корректно (1000/1000) |
| `docs/design/compare.html` | 0 внешних ссылок; все 33 `src` — `../screenshots/3c6-*.png` и `../screenshots/legacy/legacy-*.png`, все файлы существуют |
| Детерминированность mid-кадра | замер угла в растянутом transition: θ≈135° (окно ~120–160° под run-to-run jitter); PSNR mid-vs-login 16.2 dB / mid-vs-register 23.4 dB (полный кадр), ширина карточки на кадре промежуточная (88–116/128 колонн vs 83–104 у login и 83–121 у register) — кадр явно «между» гранями |

Субагенты: не использовались (запрещено в задаче).

### Не сделано / отложено
- 3c.7b-2 (P4 sidebar + P5 карточка), 3c.7b-3 (P6 upload drawer + pipeline), 3c.7b-4 (P7 3D-сцена + адаптивный менеджер качества + оптимизация `auth-object.glb` ≤ ~300 KB) — **стоп по команде человека**.
- 3D-сцена на auth-экране (заглушка `auth-3d-placeholder` готова) — 3c.7b-4.
- `make e2e-short` / `make e2e-https` в этом шаге не перепрогонялись (https-стенд уже на лимитах 1000 из TD-38; short-стенд — отдельная малая сьюит, лимиты не тронуты).

### Риски и замечания
- Mid-flip-кадр — design reference, а не pixel-assertion: угол захвата ~135° с окном ~120–160° (jitter тайминга headless). Детектор «не совпадает с login/register» — PSNR + ширина карточки, не точный кадр.
- Rate-limit-лимиты стенда 1000/мин — только для e2e-стенда (`COMPOSE_E2E`); production/dev-дефолты (10/30 на окно) не изменены.
- Токены `--auth-*` скоуплены под auth-экран; при P4 (общий sidebar) часть из них перейдёт в глобальные токены 3c.6 — маппинг описан в `PORT_PLAN.md`.
- Ветка несёт в себе 4 чужих коммита (TD-39/TD-40/гейтинг скриншотов) — при слиянии они уйдут в `main` вместе со шагом; они валидны и проверены (см. их сообщения/ADR), но формально — не часть 3c.7b-1.

### Вопросы к человеку
1. Принять 3c.7b-1 и слить ветку (пуш — человек)? Вместе с шагом в `main` уйдут коммиты `00fdea1`/`03da3c5`/`435ed49`/`de4c007` (TD-39/TD-40/гейтинг скриншотов) — согласны, или сначала вынести их отдельным слиянием?
2. Значения лимитов e2e-стенда (1000/1000, как в https-стенде TD-38) — ок?

### Решения, ждущие подтверждения
- Слияние `step/3c7b1-tokens-auth` в `main` (с 4 предшествующими коммитами ветки).
- Лимиты `COMPOSE_E2E` 1000/1000 (прецедент TD-38).
- Дальше — 3c.7b-2 только по отдельной команде.

---


---

## Отчёт: Подшаг 3c.7b-2 — P4 каркас библиотеки (sidebar/drawer) + P5 карточка модели (2026-12-03)

Ветка: `step/3c7b2-library-shell`, от `main` tip `de057f5` (merge 3c.7b-1). Работает только над внешним видом и каркасом библиотеки: поведение, API, тексты и роутинг не тронуты, 3D-сцена вьюера и upload-панель (P6/P7) — не трогать. `main` в worktree `/tmp/3c6-main-ctrl`.

### Сделано
- **Токены (ADR 0022 «Поправка 3c.7b-2»)**: глобальные токены 3c.6 в `styles/tokens.css` заменены значениями «ТЗ → старый дизайн» (источник — `PORT_PLAN.md`/legacy): `--text #F1F4FF`, `--text-muted #9CA4BC`, `--glass-border rgba(255,255,255,0.11)`, `--danger #FF7B9F`, `--success #7CF4CA` (+ `--success-bright #84FFD2`), `--warning #FBBF24`; добавлены legacy-рецепты `--bg-gradient`, `--glass-panel rgba(255,255,255,0.04)`, `--glass-card rgba(18,20,30,0.46)`, `--glass-blur-card 18px`, `--shadow-panel/card/pop`, `--accent-gradient`, `--accent-cyan-gradient`, `--accent-glow`, `--radius-card 24px`, `--touch-target 2.75rem`, `--focus-outline`, `--focus-ring`. Новый токен `--accent-bright #C084FC` — для текста на soft-accent подложках (бейдж Processing; `--accent-strong` на `--accent-soft` даёт 4.06:1 < 4.5). Совпавшие `--auth-*` (текст/радиус/граница/фон/тени/градиенты кнопок) вынесены в глобальные — `auth.css` теперь ссылается на общие; остались только auth-специфичные (flip, hero, тумблер, соц-кнопки). Экран входа визуально не изменился — подтверждено перегенерированными `3c6-*` login/register кадрами.
- **P4 — каркас** (`features/library/Sidebar.tsx` + `library.css`, `LibraryPage.tsx`): `app-shell` grid `320px / 1fr`. Glass-сайдбар: профиль из `/api/me` (аватар-инициалы 56px + cyan статус-точка, имя + логин), навигация — только реальные пункты («Библиотека» с `aria-current=page`), «Выйти» (logout + сброс `meQueryKey` + `navigate('/login', replace)`). Мёртвые пункты legacy и topbar «Premium Dark Asset Hub» не перенесены; upload-кнопка осталась в `UploadPanel`. На ≤768px — sticky topbar с hamburger и slide-in drawer: `role=dialog` + `aria-modal` (только в mobile-режиме), фокус на кнопку закрытия при открытии, focus-trap Tab/Shift+Tab, Esc / клик по backdrop / смена маршрута закрывают, возврат фокуса на opener, `inert` на основном контенте. `useMediaQuery` — через `useSyncExternalStore` (ESLint `react-hooks/set-state-in-effect`).
- **P5 — карточка** (`features/library/LibraryCard.tsx` + `model-status.ts`): слот превью фикс. пропорций `aspect-ratio 16/10` (нет layout shift); скелетон (shimmer) до загрузки; `<img>` — `alt`=имя, `loading=lazy`, `decoding=async`, `width=512`/`height=320`, `onError`/отсутствие URL → SVG-плейсхолдер в стиле legacy `ThumbnailService` (viewBox 512×320, градиент `#171726`→`#1f0e32`, cyan-рамка, расширение + имя, `useId` для градиента). Имя — `<h2>` с truncation + `title`/aria (длинные имена без пробелов не ломают сетку); размер/дата — как раньше; бейджи статусов Pending/Uploaded/Processing/Ready/Failed в стиле legacy (`modelStatusBadgeClass`), hover-подсветка без `transform` при reduced-motion; «Открыть 3D» (`Link`) / «Удалить» с inline-подтверждением; тач-мишени ≥ 44px на `pointer: coarse`.
- **Состояния списка**: пустая библиотека, скелетоны при загрузке (6 карточек, зеркалят реальную карточку метрика-в-метрику — одинаковые gap/padding/border/line-height/высота строки действий → без layout shift, E2E-замер bounding-box), ошибка списка + «Повторить» (refetch), пагинация (стиль новый, поведение/параметры без изменений).
- **Стили**: стили библиотеки вынесены в `features/library/library.css`; общие стили вьюера-возврата — `.viewer-back` в `index.css`; `.upload-panel` — legacy glass-panel (один из двух blur-слоёв). Бюджет blur на library: ровно 2 статических `backdrop-filter` (`.app-sidebar`, `.upload-panel`); topbar и карточки — без blur.
- **E2E**:
  - новый `e2e/library-shell.spec.ts` (6 тестов): drawer на 390px (открытие/закрытие, focus-trap, возврат фокуса, `inert`, Esc, клик по backdrop), SVG-фолбэк при ошибке превью (`page.route` abort `**/thumbnails/**`), длинное имя без пробелов — без горизонтального скролла, скелетон совпадает с загруженной карточкой по размеру (Δ < 1px), слот превью держит 16:10 с картинкой и без.
  - `e2e/design-a11y.spec.ts` → `axe: library shell (3c.7b-2)`: axe 0 serious/critical для библиотеки со всеми 5 статусами, для состояния ошибки списка и для открытого мобильного drawer; Tab-пордер — сайдбар (Библиотека, Выйти) до контролов upload-панели.
  - `e2e/design-screenshots.spec.ts` → `3c7b2: library shell`: каdro `3c7b2-library-{empty,models,error}-desktop` (1280×800) и `3c7b2-library-{models,drawer-open}-mobile` (390×844); модели всех статусов создаются через API (Ready — upload, Failed — corrupt GLB, Pending — `createPendingModel`, Uploaded/Processing — `setModelStatusDb`).
  - `e2e/upload.spec.ts` (без изменения поведения, только локейторы): имена карточек — `getByRole('heading', { name })` (SVG-плейсхолдер дублирует имя файла), счёт «Готово» в двухфайловом тесте ограничен `getByRole('region', { name: 'Загрузка моделей' })` (карточки теперь несут бейдж Ready, page-wide count даёт 4).
  - `e2e/helpers.ts`: `createPendingModel` (POST без upload/complete → Pending), `setModelStatusDb` (прямой `psql` только для pipeline-внутренних Uploaded/Processing; стенд определяется по схеме `E2E_BASE_URL`: http→`3dpaint-e2e`, https→`3dpaint-e2e-https` + `compose.https.yml`/профиль `https`; credentials из `infra/.env`, не логируются).
- **Скриншоты**: `make screenshots` 11 passed — 5 новых `3c7b2-*.png` + 22 перегенерированных `3c6-*.png` (из-за смены глобальных токенов); размеры подтверждены (desktop 1280×800, mobile 390×844). `compare.html` — новый трёхколоночный блок `#s-7b2` (old / 3c.6 / new): пустая библиотека, библиотека с моделями, mobile + drawer, ошибка списка.
- **Документы**: ADR 0022 (поправка 3c.7b-2: таблица токенов, `--accent-bright`, blur-бюджет, таблица контрастов бейджей), `PORT_PLAN.md` (статус, P4/P5 ✅, блок отклонений), README (Inter-only, секция каркаса, `3c7b2-*.png`), CURRENT_STATE §30 (код/проверки/размер/валидация).

### Проверено (команда → результат)
| Команда | Результат |
|---|---|
| `cd frontend && npx tsc --noEmit` | OK |
| `cd frontend && npm run lint` | 0 ошибок |
| `cd frontend && npx vitest run src` | 15 файлов / 159 тестов passed |
| `cd frontend && npm run build` | ✓; размеры — CURRENT_STATE §30.3 |
| `cd frontend && npm run gen:api:check` | `src/api/schema.ts is up to date` |
| `make test` | Models 81 + Gateway 111, 0 failed |
| `make e2e` | **80 passed, 0 failed** |
| `make e2e-https` | **82 passed, 0 failed** |
| `make check-prod` | PASS (production-дефолты не изменены) |
| `make screenshots` | 11 passed; 22 `3c6-*` перегенерированы, 5 `3c7b2-*` добавлены |

Субагенты: не использовались (запрещено в задаче).

### Не сделано / отложено
- 3c.7b-3 (P6 upload drawer + pipeline), 3c.7b-4 (P7 3D-сцена + адаптивный менеджер качества + оптимизация `auth-object.glb` ≤ ~300 KB) — **стоп по команде человека**.
- 3D-превью в карточке (реальный рендер) — Фаза 6; в 3c.7b-2 готов только слот (`<img>` + fallback), сервер отдаёт SVG-заглушку.
- Визуальный pixel-ревью скриншотов человеком: в среде нет PIL и модель не смотрит картинки — проверены наличие файлов, размеры PNG и детерминированность генерации; финальный визуальный осмотр — за человеком.

### Риски и замечания
- Смена глобальных токенов 3c.6 → legacy затрагивает все экраны; login/register подтверждены перегенерированными `3c6-*` кадрами, но пиксель-дифф против старого `3c.6` не делался (ожидаемо — палитра изменена осознанно). Все 22 `3c6-*` кадра перегенерированы, чтобы канонические скриншоты соответствовали текущему коду.
- `setModelStatusDb` — прямой `psql` в БД одноразового e2e-стенда только для pipeline-внутренних статусов Uploaded/Processing (недостижимых публичным API во время TEMP-finalize); стенд уничтожается после прогона, credentials не логируются.
- Бейдж Processing использует новый `--accent-bright` (6.6:1), а не `--accent-strong` (4.06:1) — осознанное отклонение от прямого цвета legacy ради WCAG AA; зафиксировано в ADR 0022.
- Размер: суммарный рост `index` от 3c.6 = +3.01 kB gzip (бюджет ≤ 15 kB); three-чанки не тронуты.

### Вопросы к человеку
1. Принять 3c.7b-2 и слить ветку (пуш — человек)?
2. Визуально подтвердить канонические скриншоты (`docs/screenshots/3c7b2-*.png` + перегенерированные `3c6-*.png`) и блок `#s-7b2` в `compare.html`.

### Решения, ждущие подтверждения
- Слияние `step/3c7b2-library-shell` в `main`.
- Дальше — 3c.7b-3 (P6) только по отдельной команде.

---

## Отчёт: Bugfix 3c.7b-2a — auth viewport: скроллбары без содержимого на /spa/login и /spa/register (2026-12-05)

Ветка: `step/3c7b2a-auth-viewport-fix`, от tip 3c.7b-2 (`d342cbf`). Баг найден человеком: на `/spa/login` и `/spa/register` при зуме браузера 100% были **горизонтальный и вертикальный скроллбары, хотя скроллить нечего**, и «фон выглядел сломанным»; `/spa/library` — нормальный. Запреты шага: не чинить отсутствие 3D auth-объекта (плейсхолдер — 3c.7b-4), не чинить ожидаемые 401 для `/api/me` и `/api/auth/refresh` у гостя.

### Корень (замеры, не предположения)
- **Лампы растягивали документ**: `.auth-panel::before` (`top: -50px; right: -50px`) и `.auth-panel::after` (`bottom: -100px; left: -60px`) — 230px-круги с `blur(85px)`, вынесенные за пределы viewport. Замеры (`documentElement`, headless Chromium): при 1280×800 `scrollWidth 1330` (+50px) и `scrollHeight 900` (+100px); при 1920×1080 — `1970 / 1180`; при CSS-ширине ≥ 769px перебор был на **всех** зумах 0.8–1.5; при CSS-ширине < 769px (mobile) — почти 0 (на 390×844 чистый, кроме редкого `overR=24` у brand). Вертикальный перебор рос до ~560px, когда карточка не помещалась по высоте (1366×768 @ zoom 1.5).
- **`body { min-height: 100vh }` без `dvh`** — фон не следовал за dynamic viewport (iOS Safari и аналоги).
- **Слепота тестов**: Playwright запускает headless-Chromium с `--hide-scrollbars` по умолчанию (подтверждено в исходниках Playwright 1.65.1) — скроллбары не занимали layout-пространство, и баг в e2e не проявлялся; все 80 тестов были зелёными.

### Фикс (CSS-only: `frontend/src/features/auth/auth.css`, `frontend/src/index.css`)
- `.auth-page` — ровно viewport: `height: 100vh; height: 100dvh;` (каскад), `overflow: hidden; overflow: clip;`, desktop-grid `grid-template-rows: 100%`.
- Лампы — **внутри** углов панели (`top/right: 0`, `bottom/left: 0`); `.auth-panel { overflow-x: hidden; overflow-x: clip; overflow-y: auto; overscroll-behavior: contain }` — внутренний вертикальный скролл **только** когда карточка не помещается; `.auth-shell { margin: auto }` — карточка по центру, когда помещается, и прижата к верху при скролле (не обрезается пополам, как при `align-items: center`).
- `.auth-visual { overflow: hidden; overflow: clip }` — decor-колонка не вылезает. Заодно исправлен скрытый дефект специфичности: mobile-правила `.auth-brand`/`.auth-hero` (`position: absolute`) в одноимённых single-class правилах проигрывали базовому `.auth-brand { position: relative }` — повышено до `.auth-visual > .auth-brand`/`.auth-visual > .auth-hero`.
- Мобильный query больше не переопределяет высоту `100svh` — единый dvh-каскад из базовых правил; tablet: `grid-template-rows: 40vh 60vh` (минимальные высоты колонок убраны — они тоже растягивали документ на низких окнах).
- `body { min-height: 100vh; min-height: 100dvh }` — фон следует за dynamic viewport.
- Flip, `inert`, reduced motion, адресата `/spa/login` и `/spa/register`, axe — не тронуты.

### Страж (повторение бага падает e2e)
- Новый Playwright-проект `chromium-classic-scrollbars` (`launchOptions.ignoreDefaultArgs: ['--hide-scrollbars']`) — классические скроллбары занимают layout-пространство.
- `e2e/viewport-overflow.spec.ts` (запускается в **обоих** проектах): `scrollWidth <= clientWidth` и `scrollHeight <= clientHeight` у `documentElement` и `body` на 1280×800, 1920×1080, 390×844 для `/spa/login`, `/spa/register`, SPA-404, «модель не найдена», пустой библиотеки и библиотеки с моделью — только в **успокоенном** состоянии (дождаться видимости контента). P5-скелетон при `models.isPending` — легитимный переходный рост на низких мобильных окнах, не баг и не цель стража (задокументировано в спеке).
- **Красный (до фикса)**: 4 failed — `1280x800 /spa/login: documentElement horizontal overflow — scrollWidth 1330 > clientWidth 1280` (и 1920×1080: 1970 > 1920; в обоих проектах), 2 passed (390×844).
- **Зелёный (после фикса)**: 6 passed в обоих проектах.

### Замеры после фикса
- 6 размеров (1280×800, 1366×768, 1920×1080, 2560×1440, 390×844, 768×1024) × login/register: `scrollWidth == clientWidth`, `scrollHeight == clientHeight` (перебор 0×0); зумы 0.8/1.0/1.25/1.5 — 32 строки, все 0×0.
- Короткие окна: 1280×400 — документ 0×0, внутренний скролл панели 285px (скроллится); 1280×500 — 185px; 768×600 — 56px; 390×500 — 156px. Карточка прижимается к верху, не обрезается.
- Geometry decor-элементов (brand/hero) на mobile: ни одного overrun на 24 комбинациях (4 размера × 6 зумов).

### Кадры и документы
- `e2e/design-screenshots-3c7b2a.spec.ts` — 6 канонических кадров `docs/screenshots/3c7b2a-{login,register}-{desktop,wide,mobile}.png` (снимаются **только** в классическом проекте, гостевой вид — auth-экран сам по себе). `make screenshots` обновлён: запускает обе screenshot-спеки (12 passed).
- `docs/screenshots/3c7b2a-before-{login,register}-{desktop,mobile}.png` — архивные кадры «до» (из git, коммит 3c.7b-2); вручную не переснимаются.
- `docs/design/compare.html` — раздел 13 «Auth: фикс viewport (3c.7b-2a)» с числами замеров (до: 1330×900; после: 1280×800; 1920: 1970×1180 → 1920×1080).
- ADR 0022 — «Поправка 3c.7b-2a» (корень, фикс, страж, замеры).
- TECH_DEBT: +TD-42 (случайные логины `uniqueLogin('shot')` в шапке/профиле канонических кадров библиотеки — пиксельный diff только в строке заголовка при каждой `make screenshots`; замечено при регенерации, не чинить молча).
- Перегенерированные `3c6-*`/`3c7b2-*`: auth-кадры — из-за сдвига ламп (ожидаемо; backdrop-стекло карточки пересэмплировало фоновое свечение), библиотека — только текст случайных логинов (TD-42), `3c7b2-library-models-desktop` и `3c6-library-empty-mobile` — идентичны.

### Проверено (команда → результат)
| Команда | Результат |
|---|---|
| `cd frontend && npx tsc --noEmit` / `npm run lint` | OK / 0 ошибок |
| `cd frontend && npx vitest run src` | 15 файлов / 159 тестов passed |
| `cd frontend && npm run build` | ✓; index JS 338.84 kB / gzip 106.24 kB — **не изменился** (фикс CSS-only); CSS 29,159→29,305 B raw, gzip 6,864→6,905 B = **+41 B gzip** к базе 3c.7b-2 (в бюджете ≤ 15 kB); ViewerPage 1012.11 kB / gzip 272.41 kB — без изменений |
| `cd frontend && npm run gen:api:check` | `schema.ts is up to date` |
| `make test` | Models 81 + Gateway 111, 0 failed |
| `make e2e` | **87 passed, 3 skipped, 0 failed** (3 skipped: 2 — https-only тесты `https-viewer.spec.ts` на http-стенде, как в базовой линии; 1 — 3c7b2a-кадры в неклассическом проекте) |
| `make e2e-https` | **89 passed, 1 skipped, 0 failed** (1 skipped — 3c7b2a-кадры в неклассическом проекте) |
| `make check-prod` | PASS (production-профиль: порты Caddy, без dev-origins, TLS) |
| `make screenshots` | 12 passed; 6 `3c7b2a-*` добавлены, `3c6-*`/`3c7b2-*` перегенерированы |

Субагенты: не использовались.

### Не сделано / отложено
- 3D auth-объект — 3c.7b-4 (запрет шага).
- 3c.7b-3 (P6) и всё дальше — **стоп по команде человека**.
- Фикс TD-42 (детерминированные логины в screenshot-спеке) — не по задаче.

### Риски и замечания
- `overflow: clip` на `.auth-panel` слегка обрезает тень карточки (`--shadow-card` — чёрная на тёмном) — визуально незаметно; альтернатива (`padding` под тень) ломала бы «ровно viewport».
- Красный/зелёный стража воспроизведены на том же e2e-стенде (`3dpaint-e2e`), без изменения остальных специк.

### Вопросы к человеку
1. Принять bugfix: слить `step/3c7b2a-auth-viewport-fix` в `main` (покрывает и 3c.7b-2 — ветка от её tip)?
2. Визуально подтвердить кадры `3c7b2a-*` и раздел `#s-7b2a` в `compare.html`.

### Решения, ждущие подтверждения
- Слияние `step/3c7b2a-auth-viewport-fix` в `main` (вместе с 3c.7b-2).
- Дальше — 3c.7b-3 (P6) только по отдельной команде.

---

## Отчёт: Bugfix 3c.7b-2b — шов на границе 60% auth-экрана: лампы на полновьюпортный слой + auth-only тень (2026-12-08)

Ветка: `step/3c7b2b-auth-seam-fix`, от tip 3c.7b-2a (`5f9a3e5`). Баг найден человеком: на экране входа/регистрации на границе 60% (левый край панели с карточкой) видна **вертикальная полоса-шов** — фон справа от границы выглядит «чужим» (подозревали `.auth-scene`; этот слой пустой `aria-hidden` div без фона — не причём). Выбор человека: **п.1** (лампы — на полновьюпортный слой без обрезки) + **вариант (b)** (blur тени карточки 90px → 70px).

### Корень (пиксельный A/B, не предположения)
1280×800, сумма RGB-разниц симметричных пикселей по обе стороны x=768 (шкала 0–765), максимум по экрану:

- После 3c.7b-2a `.auth-panel` — контейнер внутреннего скролла (`overflow: clip`), и её левый край — **ровно граница 60%**: всё, что рисуется в панели, обрезается там.
- Neon-лампы стояли в панели (`.auth-panel::before/::after`, 230px-круги, `blur(85px)`) — cyan-лампа у левого нижнего угла панели обрезалась левым краём в жёсткую полосу: на y=720 слева (12,21,26), справа (8,53,60).
- Тень карточки (`--shadow-card`, blur 90px) тоже обрезалась тем же краем — второй, более мягкий шов.

| A/B-профиль (CSS-оверлей на живом стенде) | max Δ |
|---|---|
| baseline (неисправленный код) | **71** (y=684, dx=8) |
| тень off | 94 (тень маскировала часть cyan-полосы) |
| cyan-лампа off | **16** (жёсткий шов исчезает) |
| purple-лампа off | 71 (на десктопе до границы не дотягивается) |
| тень + все лампы off | **4** (ровно фон — шва нет вовсе) |

Вывод: шов — артефакт обрезки в `.auth-panel`, а не «чужой» фон. На таблэте (769–1024px) purple-лампа аналогично обрезалась бы на линии 40vh.

### Фикс (CSS-only + один разметочный элемент: `auth.css`, `AuthPage.tsx`, `tokens.css`)
1. **Лампы → полновьюпортный слой**: новый `aria-hidden`-элемент `.auth-lamps` (первый ребёнок `.auth-page`, `position: absolute; inset: 0; z-index: 0; pointer-events: none`) с теми же псевдоэлементами, что раньше (230px, `blur(85px)`, `opacity: 0.55`). Обрезает его только `.auth-page` — т.е. **края экрана**; свечение проходит через границу 60% непрерывно. Позиции зеркалят старые углы панели по брейкпоинтам: desktop — purple `top: 0; right: 0`, cyan `bottom: 0; left: 60%`; tablet 769–1024 — purple `top: 40vh`, cyan `left: 0`; mobile — углы экрана. Отрицательных сдвигов нет — инвариант 3c.7b-2a (документ не растягивается) сохранён; страж `viewport-overflow.spec.ts` продолжает проходить.
2. **Тень карточки — auth-only**: новый токен `--auth-shadow-card` (`0 35px 70px rgba(0,0,0,0.55), inset ...`), hover `--auth-glass-shadow-hover` 100px → **78px** (тот же коэффициент). Глобальный `--shadow-card` **не изменён** — им пользуются карточки библиотеки.

### Страж (повторение бага падает e2e)
- `e2e/auth-seam.spec.ts` (проект `chromium`): (1) `.auth-lamps` ровно один, `.auth-lamps::before/::after` — `content: ""` и непрозрачный фон, `.auth-panel::before/::after` — `content: none` (лампы не вернулись в панель); (2) blur внешней тени `.auth-shell` ≤ **70px** в покое и ≤ **78px** на hover (бюджет 3c.7b-2b).
- Пиксельных замеров в страже нет **намеренно**: в e2e-стеке нет зависимости-декодера PNG (`sharp` — только транзитивная); визуальный референс — канонические кадры.
- **Красный (до фикса)**: 2 failed — `.auth-lamps` отсутствует; blur 90 > 70. **Зелёный (после)**: 2 passed.

### Замеры после фикса (устоявшееся состояние, 3 сэмпла — не транзиенты)
| Экран / граница | до | после |
|---|---|---|
| login 1280×800, x=768 | Δ71 | **Δ20** (y=634, dx=1 — нижняя половина карточки, обрезка 70px-размытия; согласованный trade-off варианта (b)) |
| register 1280×800, x=768 | Δ71 | **Δ20** |
| таблэт 900×1000, линия 40vh | (лампа обрезалась бы) | **Δ13** (уровень фона) |

В верхней половине карточки пиксели по обе стороны границы совпадают **точно** (L==R). На канонических кадрах: `3c7b2b-before-login-desktop.png` — Δ71, перегенерированный `3c7b2a-login-desktop.png` — Δ20 (register — то же).

### Кадры и документы
- `docs/screenshots/3c7b2b-before-{login,register}-{desktop,mobile}.png` — архивные «до» (из git, кадры 3c.7b-2a со швом); вручную не переснимаются.
- `make screenshots` (12 passed, 1 skipped): `3c6-*`/`3c7b2-*`/`3c7b2a-*` перегенерированы фиксированным билдом — auth-кадры: переезд ламп (ожидаемо, maxD до 87 на свечении), библиотека: только текст случайных логинов (TD-42).
- `docs/design/compare.html` — раздел 14 «Auth: фикс шва на границе 60% (3c.7b-2b)» (до/после login и register 1280 + mobile 390) + навигация + футер.
- ADR 0022 — «Поправка 3c.7b-2b» (корень, A/B, фикс, страж, замеры, бандл).
- `README.md` — страж `auth-seam.spec.ts`, архивные кадры `3c7b2b-before-*`.

### Проверено (команда → результат)
| Команда | Результат |
|---|---|
| `cd frontend && npx tsc --noEmit` / `npm run lint` | OK / 0 ошибок |
| `cd frontend && npx vitest run src` | 159 тестов passed |
| `cd frontend && npm run build` | ✓; бандл к базе 3c.7b-2a (замер по собранным артефактам, gzip -9): CSS 29,305 → 29,517 B (+212 B raw, **+36 B gzip**), index JS 338,837 → 338,896 B (+59 B raw, +12 B gzip — элемент `.auth-lamps`), ViewerPage без изменений — в бюджете ≤ 15 kB |
| `cd frontend && npm run gen:api:check` | `schema.ts is up to date` |
| `make test` | Models 81 + Gateway 111, 0 failed |
| `make e2e` | **89 passed, 3 skipped, 0 failed** (+2 стража шва; 3 skipped как в базовой линии: 2 https-only + кадры 3c7b2a в неклассическом проекте) |
| `make e2e-https` | **91 passed, 1 skipped, 0 failed** |
| `make check-prod` | PASS |
| `make screenshots` | 12 passed, 1 skipped; `3c7b2b-before-*` добавлены, `3c6-*`/`3c7b2-*`/`3c7b2a-*` перегенерированы |

Субагенты: не использовались.

### Не сделано / отложено
- Вариант (c) (blur 26px, обрезка тени не существует вовсе) — отклонён человеком за плоскую тень; остаточный Δ20 — цена варианта (b).
- 3c.7b-3 (P6) и всё дальше — **стоп по команде человека**.

### Риски и замечания
- `.auth-lamps` — `position: absolute` в `.auth-page` (relative, ровно viewport): документ не растягивается, но это **новая** предпосылка — лампам нельзя возвращать отрицательные сдвиги (страж viewport-overflow это поймает).
- Тень на 70px всё ещё обрезается левым краем панели в нижней половине карточки (Δ20) — намеренно, согласовано.

### Вопросы к человеку
1. Принять bugfix: слить `step/3c7b2b-auth-seam-fix` в `main` (покрывает 3c.7b-2 + 3c.7b-2a + 3c.7b-2b — ветка от tip 3c.7b-2a)?
2. Визуально подтвердить кадры `3c7b2b-*`/перегенерированные `3c7b2a-*` и раздел `#s-7b2b` в `compare.html`.

---

## Исходные (детальные) чек-листы фаз, заменённые компактной версией в `IMPLEMENTATION_PLAN.md`

## Фаза 3. Frontend выделен из монолита

**Цель:** UI живёт в `frontend/` как SPA на Vite + Three.js; монолит отдаёт JSON, а не Razor-страницы.

Эту фазу выполнять **по одной странице/экрану за PR**.

**3a. Подготовка**
- [x] В `docs/CURRENT_STATE.md` составить инвентарь экранов (Views) и JS-кода (`wwwroot/`): что свой код, что чужие библиотеки. → раздел 11 (2 экрана: Auth, Home; мёртвый код вынесен отдельно).
- [x] Выбрать UI-фреймворк, зафиксировать в ADR. → **React 19 + Vite 7 + TS strict** (человек 2026-11-22 подтвердил стек: React, Three.js через `@react-three/fiber`, TanStack Query, React Router, Vitest/Playwright); ADR 0011.
- [x] Создать `frontend/` (Vite + TS strict, ESLint, Prettier, Vitest). Dockerfile (multi-stage: build → nginx).
- [x] Gateway: маршруты `/api/*` → монолит, `/assets/*` + `/spa/*` → frontend, остальное → монолит (catch-all; **без** `/legacy`-префикса — старые страницы остаются на прежних URL, решение человека 2026-11-22). Приоритеты + тесты — в `Gateway.Tests`.

**3b. API в монолите (для каждого экрана)** — отдельного шага нет: JSON-эндпоинты добавляются внутри шагов 3c.1/3c.2.
- [x] 3b.0 (2026-11-23, `step/3b0-csrf-origin`): CSRF-защита мутаций `/api/**` — Origin-проверка в Gateway (403 ProblemDetails) + `Content-Type: application/json` для JSON-эндпоинтов монолита (415); OpenAPI только в `Development`; ADR 0011 §6.
- [x] JSON-эндпоинты auth (`/api/auth/login|register|logout`, типизированный `/api/me`) — добавлены в 3c.1 рядом с Razor-действиями (не удаляя их), с явными `ProducesResponseType` для OpenAPI.
- [x] Генерация TS-клиента из OpenAPI (`openapi-typescript`) — `npm run gen:api` (с 3a; с 3c.1 — `SWAGGER_URL` overridable).
- [x] JSON-эндпоинты библиотеки — 3c.2: маршрут выбран **`/api/models`** (не `/api/files/{id}`) — совпадает с целевым API из ARCHITECTURE.md §7.2, зафиксировано в ADR 0013; старые `/api/files/**` не тронуты.

**3c. Перенос экранов (по очереди)**
- [x] 3c.1 (2026-11-24, `step/3c1-auth-screens`): `/spa/login`, `/spa/register`, защищённый `/spa/library`-заглушка, TanStack Query (`useMe`), Playwright E2E через Gateway, dev-origin Vite (compose.dev.yml), усиление Origin-проверки до разбора URL + фикс чтения env `PUBLIC_ORIGIN` (регресс-тест); отчёт ниже.
- [x] 3c.1a (2026-11-24, `step/3c1a-hardening`): rate limit на Gateway `POST /api/auth/login|register` (in-memory sliding window, дефолт 10/60 с на клиента, 429 ProblemDetails + `Retry-After`, `KNOWN_PROXIES`/`KNOWN_NETWORKS` для `X-Forwarded-For`, fail-fast на невалидном конфиге; ADR 0011 §6.2, TD-25) + dev-профиль: Vite-контейнер под `UID:GID` хоста, `node_modules` в именованном томе (one-shot `vite-node-modules-init`), в `frontend/` нет root-файлов; отчёт ниже.
- [x] 3c.2 (2026-11-24, `step/3c2-library`): `make e2e` (изолированный Playwright-стенд `3dpaint-e2e`, свой порт, `RATE_LIMIT_REQUESTS_PER_MINUTE=100`, teardown); монолит: `GET /api/models` (пагинация, `pageSize` 1..100), `GET/DELETE /api/models/{id}` (owner-check в SQL, чужой `id` — 404; DELETE — S3 + БД, идемпотентен); чистые DTO (без внутренних хостов, S3-ключей-полей, данных владельца — E2E-проверка); SPA `/spa/library`: список, presigned-превью (один повтор при истечении), пагинация, удаление с подтверждением; E2E `e2e/library.spec.ts` (10/10 ×2). Отчёт ниже.
- [x] 3c.3 (2026-11-24, `step/3c3-viewer`): `/spa/models/:id` — 3D-вьюер (Three.js 0.187 + @react-three/fiber + drei, ленивый чанк): GLB из S3 по presigned URL (стриминг + прогресс, один повтор со свежей ссылкой, abort не ошибка), доверенный `LoadingManager` (только `blob:`/`data:`, внешние URI из недоверенного GLB не уходят в сеть — ADR 0014), OrbitControls + сброс, камера по bounding box, инфо-панель (вершины/треугольники/меши/материалы/текстуры/размеры/UV), dispose GPU-ресурсов (E2E-проверка утечки), не-GLB → уведомление + «Скачать», Draco/Meshopt — явное сообщение (TD-26), S3-CORS на все SPA-origins; 28 unit-тестов + E2E `e2e/viewer.spec.ts` (5 сценариев, `make e2e` 15/15); крупный GLB ~51.5 МБ проверен. Отчёт ниже.
- [x] 3c.4 (2026-11-24, `step/3c4-upload`): временный экран загрузки на `/spa/library` (кнопка + drag&drop, очередь до 2 файлов, XHR-прогресс, отмена/повтор, клиентская валидация по `GET /api/config` до сети; отмена не оставляет записей в БД/S3); единый лимит `MAX_UPLOAD_BYTES` (дефолт 100 MiB) для Gateway и монолита (envelope-запас на body-уровне + app-level 413 ProblemDetails; E2E: прямой 413 монолита и файл ровно в лимит через Gateway); публичный `GET /api/config` (лимит + `allowedUploadExtensions: [".glb"]`); серверная GLB-валидация (magic `glTF`, версия 2, длина заголовка ≤ размеру файла) на общем upload-эндпоинте до S3/БД, битый GLB → 400 ProblemDetails; фикс 3c.3/решение 11: пиксель-проба вьюера в первом непустом кадре без `preserveDrawingBuffer`; ADR 0015; E2E `e2e/upload.spec.ts` (7 сценариев). Отчёт ниже.
- [x] 3c.5 (2026-11-25, `step/3c5-compressed-glb`): вьюер декодирует сжатые GLB — Draco, Meshopt, KTX2/BasisU — локальными копиями декодеров three r187 (без CDN): `scripts/sync-decoders.mjs` (hooks `predev`/`prebuild`) копирует ассеты в `public/assets/decoders/three-<версию>/` (nginx: immutable-кэш, Gateway `/assets/{**}` → frontend) и пишет `src/generated/decoder-version.ts`; ленивый чанк `glb-decoders` (только если файл требует декодер), доверенный `LoadingManager` разрешает локальный префикс декодеров; `extensionsRequired` с неподдерживаемым расширением → отклонение до парсинга с именем; `compression`/`decode-timeout` (60 с, отдельно от скачивания)/`aborted` — отдельные ошибки, декодеры диспозятся; `scripts/inspect-glb.mjs` (`npm run inspect:glb`); E2E `e2e/compressed-glb.spec.ts` (5 сценариев: 3 формата, локальность запросов, утечка GPU, неподдерживаемое расширение); фикстуры генерируются в памяти (`src/test/gltf-fixture.ts`); TD-26 закрыт, TD-29/TD-30 открыты; ADR 0014 §2. Отчёт ниже.
- [x] 3c.6 (2026-11-30, `step/3c6-design`, rebased на tip 5.5): визуальный редизайн SPA — **только внешний вид** (поведение/API/роутинг/логика не тронуты; единственное отклонение — новый SPA-404-экран вместо тихого редиректа, задокументировано в ADR 0022): тёмная glassmorphism-тема в заданной палитре (фон `#0D0D12`, primary `#8A2BE2`, secondary `#00F0FF`, blur 24 px, без переключателя темы), семантические токены `--success/--warning/--danger`; hex-паттерн фона на `body::before` (SVG data-URI, `z-index: -1`, `pointer-events: none`), self-hosted шрифты `@fontsource` Inter 400/500/600 + Montserrat 600/700 (latin+cyrillic, `font-display: swap`, без внешних доменов — runtime-смок: внешних запросов нет); единый источник токенов `src/styles/tokens.css` (контрасты задокументированы, все текстовые ≥ 4.5:1, WCAG AA), `index.css` собран на токенах, инлайновых цветов в компонентах нет (фон сцены вьюера выровнен с `--bg`); видимое `:focus-visible`, тач-мишени ≥ 44 px на `pointer: coarse`, `prefers-reduced-motion`; E2E `e2e/design-a11y.spec.ts` (axe WCAG 2.0/2.1 A+AA: 0 serious/critical на login/register/library-empty/library-with-models/viewer; Tab-ордер login-формы и upload-панели; видимое focus-кольцо; мобильный 390 px: нет оверфлоу, block-контролы ≥ 44 px) и `e2e/design-screenshots.spec.ts` (21 референсный PNG 1280×800/390×844 в `docs/screenshots/3c6-*.png`: login/register/library/upload/viewer + loading/parse-error/context-loss + «Модель не найдена» + SPA 404; мгновенные состояния детерминированы Playwright-route); three.js/WebGL вне вьюера не грузятся (в `index`-чанке 0 ссылок); размер (база = tip 5.5): index JS 328.08→328.55 kB (**+0.16 kB gzip**, бюджет ≤ ~25 kB без шрифтов), ViewerPage 1,012.11 kB — без изменений, CSS 5.45→14.18 kB (gzip 1.59→3.52), шрифты woff2 155.7 КБ (бюджет ≤ ~400 КБ); README, ADR 0022 (финальная палитра + таблица контрастов + решения), CURRENT_STATE §29. В `Makefile` перенесён rate-limit https-стенда из TD-38 (`1000/1000`, строка `COMPOSE_E2E_HTTPS` содержательно идентична `step/5-4b-td38-e2e-flake` — расширенный сат 65 тестов упирается в дефолтный refresh-лимит 30/мин; CURRENT_STATE §29.4). Финальная валидация: `make e2e` 63 passed, `make e2e-short` 1 passed, `make e2e-https` 65 passed, `make check-prod` PASS, frontend lint/test/build, `gen:api:check`. Отчёт ниже.
- [x] 3c.7a (2026-12-01, `step/3c7a-legacy-design-inventory`, от `step/3c6-design`; **только разведка и спецификация — код SPA не тронут**): инвентаризация старого Razor UI для переноса в SPA (решение человека: старый дизайн — источник истины, при конфликте с палитрой ТЗ 3c.6 выигрывает старый). Старый UI извлечён в `.tmp/legacy-ui/` (`git archive` тега `pre-razor-removal`, каталог в `.gitignore`); поднимался живой legacy-стенд (worktree `.tmp/legacy-stand`, compose-проект `3dpaint-legacy`, подсеть 172.31, порты 18290/19100/15432 — monolith + Postgres + SeaweedFS, регистрация/логин/загрузка проверены end-to-end); 18 референсных скриншотов 1280×800/390×844 в `docs/screenshots/legacy/` (headless Chromium + SwiftShader, 3D-рендер подтверждён diff-проверкой WebGL on/off; ≤ 230 KB/шт., итого 2.9 MB). Деливераблы: `docs/design/LEGACY_UI.md` (полный инвентарь: 2 экрана, состояния, все CSS-значения, анимации, интерактив, русские тексты, 3D-детали: камера/свет/модель/поведение, адаптивность, сторонние библиотеки с версиями/лицензиями, 10 дефектов legacy), `docs/design/DISCREPANCIES.md` (таблица 24 расхождения: усилия S/M/L, риски perf/a11y/webgl, рекомендация port/adapt/reject, ссылки на скриншоты, top-10), `docs/design/compare.html` (локальная страница «старое/новое» на обеих ширинах, без внешних ресурсов), `docs/design/PORT_PLAN.md` (порядок P1–P8, маппинг токенов с таблицей конфликтов «token: ТЗ → old» — все старые цвета проходят WCAG AA без корректировок, список React-компонентов, 3D-подход в новых ограничениях (lazy-чанк, fallback, reduced-motion, DPR cap, dispose, ≤768px — fallback), оценка бандла, 5 вопросов к человеку). Третий-партиски-ассеты (Bootstrap 5.3.3, jQuery 3.7.1, three r157, GLB 3.7 MB) **не коммитились** (в репо только свои скриншоты и документы); three r157/Bootstrap/jQuery в views не используются (Bootstrap/jQuery/site.css — мёртвые ассеты). Ключевой блокер для 3c.7b — Q1: лицензия `auth-object.glb` («Spartan_Black_Shader», атрибуция отсутствует). Ожидает: человек смотрит `compare.html` + отвечает Q1–Q5 → старт 3c.7b. — **Принято 2026-12-01.** Ответы человека (полные формулировки в сообщении человека от 2026-12-01; фиксируются в `docs/design/ASSETS.md` + `PORT_PLAN.md` в 3c.7b-1): **Q1** — `auth-object.glb` подтверждён как собственный ассет проекта, используем; создать `docs/design/ASSETS.md` (запись о подтверждении владельца + дата, что нашлось в блоке glTF); оптимизация ≤300 КБ — в 3c.7b-4. **Q2 (пересмотрено)** — на ≤768px 3D-сцена **живая по умолчанию** + адаптивный менеджер качества (3c.7b-4): FPS-монитор (прогрев 1 c, скользящее среднее ~2 c; <40 fps → DPR 1; <24 fps → статичный fallback до сессии), `navigator.getBattery` (Chromium: ≤15% и не заряжается → fallback), `navigator.connection.saveData`, `prefers-reduced-motion`, `document.hidden` → пауза, тумблер «Эффекты» в UI (localStorage с try/catch, по умолчанию «авто»); проверить по актуальным докам, есть ли API «режим энергосбережения» (если найден — описать); ограничения (Safari/Firefox без Battery API — опора на FPS) записать в PORT_PLAN.md; менеджер покрыть unit-тестами на подменяемых часах/FPS. **Q3** — только Inter (Montserrat убрать). **Q4** — мёртвые элементы убрать; соц-кнопки — неактивные «Скоро». **Q5** — ОДИН экран, две панели, **переворот** гласс-карточки (как в старом; crossfade только при reduced-motion); один компонент, адрес синхронен стороне (/spa/login, /spa/register), прямая ссылка — без анимации, переворот — history push, «Назад» — переворот обратно; E2E: прямой заход/переворот/Назад/reduced-motion, axe на обеих сторонах, Tab только по видимой (inert), соц-кнопки вне Tab-порядка. Технические требования к перевороту (прототип ДО вёрстки, результат в отчёте): (1) backdrop-filter внутри 3D-переворота в Chromium — проверить headless+доки, решение: blur на неподвижной подложке либо полупрозрачные грани + статичный blur контейнера, без «мигания»; (2) скрытая грань `inert`+`aria-hidden`, фокус на первое поле видимой стороны после переворота, aria-live «Регистрация»/«Вход»; (3) `backface-visibility: hidden` (+`-webkit-`), `perspective`, без прыжка высоты; (4) reduced-motion — crossfade; (5) длительность/easing из старого CSS (LEGACY_UI.md). **3c.7b разбит на 4 подшага**: 3c.7b-1 (P1 токены + P2/P3 вход/регистрация с переворотом, БЕЗ 3D; ветка `step/3c7b1-tokens-auth` от main) → стоп; 3c.7b-2 (P4 sidebar + P5 карточка); 3c.7b-3 (P6 upload drawer+pipeline); 3c.7b-4 (P7 3D-сцена + адаптивный менеджер + оптимизация GLB). Блокировщик старта 3c.7b-1: 5.5/3c.6/5.4b/5.4c/3c.7a ещё не слиты в `main` (человек сливает/пушит сам; на 2026-12-01 origin/main = 1c8f0f6, веток на origin нет).
- [x] 3c.7b-1 (2026-12-02, `step/3c7b1-tokens-auth`, от `main` tip `58e105e`; **P1 токены + P2/P3 вход/регистрация — БЕЗ 3D-сцены**): ответы человека Q1–Q5 применены и зафиксированы в репо. **Q1**: `docs/design/ASSETS.md` — реестр ассетов: `auth-object.glb` — собственный ассет проекта, использование подтверждено владельцем (2026-12-01), что нашлось в блоке glTF (2 меша, 1 PBR-материал, 4 PNG-текстуры, 3.7 MB); оптимизация ≤ ~300 KB — в 3c.7b-4. **Q3**: Montserrat удалён, только Inter (`--font-display: Inter 600`). **Q4**: мёртвые заглушки legacy («Забыли пароль?», «Перейти в модуль…», order-tracker «07» ) не перенесены; social G/GH/D — неактивные кнопки с бейджем «Скоро» (disabled, вне Tab-порядка). **Q5**: один экран `features/auth/AuthPage.tsx` — две грани одной glass-карты с 3D-flip; `/spa/login` и `/spa/register` рендерят один компонент; flip = `history.pushState` (адрес синхронен стороне), прямой заход — без анимации, «Назад» — переворот обратно; скрытая грань `inert` + `aria-hidden` (Tab-порядок только видимой стороны), фокус на первом поле видимой стороны, `aria-live` объявления; reduced-motion — crossfade без вращения. Механика flip — прототип ДО вёрстки (headless Chromium + доки), решение: blur на неподвижной подложке (без «мигания» размытия), `backface-visibility: hidden` + `-webkit-`, контейнер с `perspective`, высота без прыжка, длительность/easing из legacy CSS (500 ms ease-in-out) — `docs/design/FLIP_PROTOTYPE.md`. **P1**: скоупированные токены `--auth-*` в `tokens.css` (старый дизайн — источник истины для auth; глобальные токены 3c.6 не тронуты — остальные экраны не меняются до P4). **P2/P3**: split 60/40, бренд + hero, floating labels, градиентные кнопки с shimmer, неоновые лампы (≤ 2 blur-слоя, лимит ADR 0022), область-заглушка под будущую 3D-сцену (`auth-3d-placeholder`, 3c.7b-4), mobile 390px (оверфлоу нет, контролы ≥ 44 px). E2E: `e2e/auth-flip.spec.ts` (прямой заход без анимации, переворот меняет адрес, «Назад» возвращает, `inert`/`aria-hidden` скрытой грани, reduced-motion без вращения) + axe на обеих сторонах + Tab-порядок (обновлены `auth.spec.ts`, `design-a11y.spec.ts`, `helpers.ts`); логин/регистрация работают как раньше. Скриншоты: обе стороны 1280×800 и 390×844 + кадр середины переворота (детерминированный: transition растянут до 2 c) — `make screenshots`. Бандл (база 3c.6): index JS 328.55 → 332.23 kB (gzip ~104.1 → ~104.3 kB, +0.2), CSS 14.18 → 22.85 kB (gzip 3.52 → 5.70), шрифты woff2 155.7 → 93.7 kB (−Montserrat), ViewerPage без изменений. `PORT_PLAN.md` обновлён: статус, отклонения, §4.1 — спецификация адаптивного менеджера качества для 3c.7b-4 (**Q2 пересмотрено: на ≤768px live-сцена по умолчанию** + менеджер: FPS-прогрев 1 c / скользящее среднее ~2 c, <40 fps → DPR 1, <24 fps → static до сессии, getBattery ≤15% и не заряжается → static, saveData, reduced-motion, hidden → пауза, тумблер «Эффекты» auto/on/off, localStorage try/catch; проверка по актуальным докам: **прямого Web-API «режим энергосбережения» нет** — только explainer w3c/battery#9, не реализован; ограничения Safari/Firefox без Battery API — опора на FPS; unit-тесты менеджера на подменяемых часах/FPS — в 3c.7b-4). ADR 0022 — поправка (Inter-only, `--auth-*`, blur-бюджет). `compare.html` (3c.7a) — без правок, проверен: только локальные ресурсы, путь `docs/design/compare.html`. **Остановлено по требованию человека: 3c.7b-2/3/4 — только по отдельной команде.** Отчёт ниже.
- [x] 3c.7b-2 (2026-12-03, `step/3c7b2-library-shell`, от `main` tip `de057f5`; **P4 каркас (sidebar/drawer) + P5 карточка модели — только внешний вид и каркас; поведение/API/тексты/роутинг не тронуты, 3D-сцена и upload-панель не тронуты**): глобальные токены 3c.6 заменены значениями «ТЗ → старый дизайн» (ADR 0022 «Поправка 3c.7b-2», финальная таблица контрастов), совпавшие `--auth-*` слиты в глобальные (экран входа визуально не изменён — подтверждено перегенерированными `3c6-*`-скриншотами). **P4**: glass-сайдбар — профиль из `/api/me` (имя + логин + инициалы-аватар, статус-точка), навигация только реальными пунктами («Библиотека», «Выйти»), мёртвые пункты legacy и topbar «Premium Dark Asset Hub» не перенесены; на ≤768px — slide-in drawer (`role=dialog`/`aria-modal`, focus-trap, Esc/клик по backdrop/смена маршрута закрывают, возврат фокуса на opener, `inert` основного контента). **P5**: карточка — слот превью фикс. пропорций 16:10 (без layout shift), скелетон до загрузки, SVG-плейсхолдер в стиле legacy (512×320, градиент `#171726`→`#1f0e32`, cyan-рамка, расширение + имя) при отсутствии/ошибке превью, готовый слот для превью Фазы 6 (`<img>` alt=имя, `loading=lazy`, `decoding=async`, `onError`→плейсхолдер, `width`/`height` заданы), имя с truncation + `title`/aria, размер/дата, бейджи статусов Pending/Uploaded/Processing/Ready/Failed в стиле legacy (контраст ≥ 6.6:1; Processing — через новый токен `--accent-bright`, т.к. `--accent-strong` даёт 4.06:1), hover без `transform` при reduced-motion, «Открыть 3D»/«Удалить», inline-подтверждение удаления, тач-мишени ≥ 44px на `pointer: coarse`. Состояния: пустая библиотека, скелетоны при загрузке (зеркалят карточку метрика-в-метрику — без layout shift), ошибка списка + «Повторить», пагинация (стиль новый, поведение как было). Бюджет blur на library: ровно 2 статических `backdrop-filter` (`.app-sidebar`, `.upload-panel`). E2E: новый `library-shell.spec.ts` (6 тестов: drawer 390px — focus/inert/Esc/backdrop, SVG-фолбэк по `page.route`-ошибке превью, длинное имя без пробелов не даёт горизонтального скролла, скелетон=карточка по размеру, слот 16:10 с/без картинки) + axe library (все статусы / ошибка / mobile drawer) в `design-a11y.spec.ts` + кадр `3c7b2` в `design-screenshots.spec.ts`; `upload.spec.ts` — имена карточек через `getByRole('heading')` (SVG-плейсхолдер дублирует имя), счёт «Готово» в очереди ограничен регионом «Загрузка моделей» (карточки несут бейдж Ready); `setModelStatusDb` (helpers) определяет стенд по схеме `E2E_BASE_URL` (http→`3dpaint-e2e`, https→`3dpaint-e2e-https`). Скриншоты: 5 новых `3c7b2-*.png` (1280×800 / 390×844) + 22 перегенерированных `3c6-*.png` (смена глобальных токенов), `make screenshots` 11 passed; `compare.html` — трёхколоночный блок old/3c.6/new (`#s-7b2`). Бандл (база tip 3c.7b-1): index JS 332.23→338.84 kB (gzip 104.29→106.14, **+1.85**), CSS 22.85→29.16 kB (gzip 5.70→6.89), шрифты 93.7 kB (0), ViewerPage/glb-decoders ≈0; **суммарный рост index от 3c.6 = +3.01 kB gzip (бюджет ≤ 15 kB)**. ADR 0022 (поправка 3c.7b-2), `PORT_PLAN.md` (P4/P5 ✅ + отклонения), README, CURRENT_STATE §30. Валидация: `make e2e` 80 passed, `make e2e-https` 82 passed, `make test` (Models 81 + Gateway 111), `make check-prod` PASS, lint/tsc/build/`gen:api:check` OK, unit 159. Отчёт ниже.
- [x] H (2026-11-25, `step/https-lan`): TLS-контур **Caddy** (профиль `https`, образ `caddy:2.11.9-alpine` с закреплённым тегом, `infra/caddy/entrypoint.sh` генерирует Caddyfile из env, том `caddydata` — CA стабильно между пересозданиями контейнера): наружу публикуются **только** порты Caddy на `BIND_ADDR` (сайт `:443`, S3 `:9443` в lan / SNI на `:443` в prod), Gateway и S3 остаются loopback-only; `TLS_MODE=lan` (внутренний CA, **без HSTS**) / `prod` (Let's Encrypt, HSTS); `app-network` закреплена за `172.28.0.0/16`, Caddy — фиксированный IP `172.28.0.10` = `KNOWN_PROXIES` Gateway (точный IP, не подсеть: хост через bridge `172.28.0.1` не подделывает XFF — проверено live); исправлены два дефекта Gateway: IPv4-mapped-канонизация в `TrustedProxyClientKeyResolver` (4 регресс-теста) и часы `SlidingWindowCounter` (ms→ticks; окно больше не залипает, тест с реальными часами); `make e2e-https` — одноразовый стенд, полный прогон через Caddy + `e2e/https-viewer.spec.ts` (CA: Chromium — SPKI-список, Node — `NODE_EXTRA_CA_CERTS`; в хостовый trust-store ничего не ставится) — 30/30; plain `make e2e` 29 passed + 1 skipped; Gateway-тесты 54/54; README (установка корневого сертификата), ADR 0016. Отчёт ниже.
- [x] Страница просмотра модели (Three.js: `GLTFLoader`, OrbitControls, освещение, ресайз) — 3c.3.
- [x] Страница загрузки модели (пока через монолит, presigned-загрузка будет на Фазе 5) — 3c.4.
- [ ] Остальные экраны из инвентаря.
- [ ] Для «paint»-функционала (если он есть на клиенте) перенести логику в модули `frontend/src/features/...` без изменения поведения.

**3d. Зачистка (только после подтверждения человека)**
- [x] 3d.0 (2026-11-25, `step/3d0-smoke-baseline`): предзачисточная проверка. `infra/check-prod-stack.sh` + `make check-prod`: production-профиль (`infra/compose.yml` + `infra/compose.https.yml`, profile `https`) через `docker compose config --format json` — наружу только Caddy на `BIND_ADDR`, у монолита нет опубликованных портов, нет dev/e2e-origin (5173/18090), для `TLS_MODE=prod` — падение при `localhost`/`127.0.0.1`/`http://` в `PUBLIC_ORIGIN`/`S3_CORS_ORIGINS`. Смоук-сьюит «после зачистки» — `CURRENT_STATE.md` §12: таблица «сценарий → как проверяется» (включая `make e2e-https`) + список сценариев, уходящих вместе с Razor. Отчёт ниже.
- [x] 3d.1 (2026-11-25, `step/3d1-spa-root-redirect`): редирект `/` → `/spa/` в Gateway (`RootRedirectMiddleware`, 302, **относительный** `Location: /spa/`, без собственного абсолютного URL; только `GET`/`HEAD`, `POST /` уходит на монолит). Origin сохраняется через Caddy на https/нестандартном порту (E2E: `https-viewer.spec.ts`). Убрана заглушка «Проверить /api» (`ApiCheck`: компонент, тест, CSS, импорт из `LibraryPage`); `/api/health` остался. Корень SPA через `/api/me` (гость → `/login`, авторизованный → `/library`) — E2E `root-redirect.spec.ts`. Навигация вьюер↔библиотека без полной перезагрузки — E2E `viewer.spec.ts` (маркер на `window` переживает pushState). Headless-скриншоты через HTTPS-стенд: `docs/screenshots/3d1-{login,library,viewer}{,-mobile}.png` (390 px). Gateway-тесты 58/58, E2E `make e2e` 31 passed + 2 skipped, `make e2e-https` 33 passed. Отчёт ниже.
- [x] 3d.2 (2026-11-25, `step/3d2-remove-razor`): удаление Razor — монолит API-only (ADR 0017). Удалено 80 файлов: `Views/` (6), `wwwroot/` (72: CSS/JS, Bootstrap, jQuery, three.js, `models/auth-object.glb`), `AccountController.cs`, `HomeController.cs`. `Program.cs`: `AddControllersWithViews()` → `AddControllers()`, убраны `UseStaticFiles`, `UseExceptionHandler("/Home/Error")` (action не существовал, TD-5), конвенционный `MapControllerRoute`; **добавлен `app.MapControllers()`** — без него после удаления `MapControllerRoute` весь `/api/**` отдавал 404 (атрибут-роутинг требует `MapControllers()`; поймано живым прогоном). csproj: вычищены мёртвые ссылки на удалённую статику (`wwwroot\Новая папка`, `wwwroot\js\*.js`, `Pages\**`). Мёртвый, но не Razor-only код **сохранён** (TD-7: `DeleteAccountAsync`/`FileUploadViewModel`/`_fileStorageService`; TD-10: `System.Reactive`) — по правилу не удалять без подтверждения. Gateway: новый `LegacyRazorRedirectMiddleware` (GET/HEAD `/Home/**`, `/Account/**` → `302 /spa/`, lookalike → 404), убран catch-all-маршрут монолита, `MapFallback` → `404` JSON; 60 тестов. Замеры: файлы 122→42, диск 15M→272K, образ 360MB→340MB, сборка 35.6s→25.6s, предупреждений 7 (новых нет). Валидация: `make test` (60 Gateway-тестов), `make up` (health 200), `make check-prod` (PASS), `make e2e` (31), `make e2e-https` (33). Тег `pre-razor-removal` до изменений.

**Готово, когда:** весь UI работает из `frontend/`, чек-лист §12 проходит (включая `make e2e-https` и `make check-prod`), `npm run lint && npm test && npm run build` зелёные, в git нет `node_modules` и чужих библиотек.

---

---


## Шаг 3c.7b-4 — живая 3D-сцена входа (2026-12-09, ветка `step/3c7b4-auth-scene`)

Последний пункт PORT_PLAN (P7 + проверки P8): экран входа получил ту самую живую
сцену, которая была в старом дизайне.

- **Ассет**: 3.7 MB «Spartan_Black_Shader» из истории git оптимизирован до 209 KB
  (−94.4%): текстуры 1024 PNG → 512 WebP q82 (−97% по текстурам), геометрия
  Meshopt, dedup/prune/weld. Пайплайн — dev-скрипт на gltf-transform + sharp;
  исходник в git не возвращается, в сборке лежит только результат, URL несёт
  контент-хэш (immutable-кэш `/assets/**`). До/после — реальные кадры одной и той
  же сцены: `docs/screenshots/3c7b4-glb-before-after.png`; пиксельные метрики
  исходного и оптимизированного файла совпадают.
- **Сцена**: порт `wwwroot/js/auth-visuals.js` — камера, три точки-света + fill +
  rim + ambient, якорь модели, вращение, параллакс (на touch выключен) и таблица
  материалов по стадиям формы (пусто → wireframe, 1 поле → матовая глина, 2 →
  первая покраска, 3 → цветной свет, 4/вход → полированный металл). Осознанные
  отличия (время-независимая анимация, явный «баг с переменной» света, отсутствие
  CSS-blur поверх canvas) описаны в шапке модуля.
- **Качество**: чистая машина состояний с подменяемыми часами (FPS-прогрев 1 с,
  окно 2 с, пороги 40/24; батарея ≤15% без зарядки; save-data; reduced-motion;
  `document.hidden`; DPR ≤ 2) + тумблер «Эффекты» (Авто/Вкл/Выкл, localStorage с
  try/catch). Прогрев начинается после загрузки GLB — стоимость загрузки не
  наказывает посетителя.
- **Загрузка**: собственный lazy-чанк (`React.lazy` + `requestIdleCallback` после
  первого кадра формы), `three.js` — общий vendor-чанк с вьюером; статичный кадр
  сцены — свой WebP, показывается до готовности, без WebGL, при потере контекста
  и в `static`.
- **Тесты**: 19 новых unit-тестов; e2e-спека с пиксельными проверками живой сцены
  (Playwright-проект `chromium-webgl` на SwiftShader + e2e-only диагностика),
  fallback без WebGL, «Выкл» с перезагрузкой и 10 заходов без утечек рендереров;
  скриншоты `3c7b4-*` через `npm run screenshots`.
- **Не проверено**: полный `make e2e`/`axe`/`viewport-overflow` на стенде и
  перегенерация остальных канонических кадров — упирается в недоступный nuget.org
  (TD-51, .NET-стенд).

## Шаг 3c.7b-4a — доработки сцены и формы входа (2026-12-09, ветка `step/3c7b4a-scene-polish`)

- **Свет**: встроенный `RoomEnvironment` + PMREM, `envMapIntensity` по стадиям (`0.06` wireframe, `0.12` глина, `0.25` покраска, `0.5` металл), точечные источники ×1.15 к legacy; яркость металла p50 `8 → 54`, p90 `43 → 138`, p99 `63 → 227`.
- **Композиция**: модель смещена над hero-текстом (0 px² перекрытия с hero/брендом/формой на 1280×800, 1920×1080, 1366×768); на 390px отцентрирована выше карточки.
- **UI**: мобильный тумблер «Эффекты» в правом верхнем углу (≥44px, `aria-labelledby`), тёмная стилизация нативного `type="date"`, список ошибок полей (`aria-describedby`), локальный 4-уровневый индикатор силы пароля (`aria-live="polite"`, минимум 10 как на Auth, не обещает «надёжно» и не блокирует отправку), подпись кнопки «Входим…» / «Регистрируем…» с `aria-busy` и защитой от повторной отправки.
- **Скриншоты и проверки**: 10 кадров `3c7b4a-*` + коллаж до/после по стадиям; vitest 215, e2e `auth-polish` + `auth-scene` (axe 0 при живой сцене), overflow 0.

## Шаг 3c.7b-4b — положение сцены по legacy-эталону (2026-12-12, `step/3c7b4b-scene-layout`)

- Эталон — `docs/screenshots/legacy/legacy-auth-login-1280.png`; измерен bbox модели
  (x 0.216–0.732, y 0.140–0.652 колонки, центр 0.474/0.396) тем же способом, что и
  новая сцена (bbox непрозрачных пикселей; для PNG — силуэтные края с исключением
  блоков разметки).
- Сцена переставлена и увеличена под эталон (`MODEL_SCALE 8.6`, `ANCHOR_NDC_X
  -0.115`, `ANCHOR_Y -1.06`, начальный поворот 0.65): новые доли 0.220–0.724 /
  0.126–0.614, центр 0.473/0.371 — все отклонения ≤10 %.
- Hero-надпись закреплена внизу (`bottom: 28px`, абсолютно на ≥769px) — не зависит
  от высоты окна; тумблер «Эффекты» переехал в правый верхний угол колонки.
- Узкие и низкие окна: отдельные коэффициенты масштаба для полосы 769–1024px и
  телефонов; hero в планшетном диапазоне ограничен по размеру; перекрытий 0.
- Кадры `3c7b4b-*` + `3c7b4b-reference-vs-new.png`, compare.html §15, ADR 0022
  поправка 4b, статичный кадр перегенерирован.
