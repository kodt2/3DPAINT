# Текущее состояние системы (3DPAINT)

> **Обновлено: 2026-12-09.** Активная ветка: `step/6.0-broker-contracts` (от `main` tip `ac0731b`); 3c.7b-3 слита человеком (merge `ac0731b`). Дерево чистое.
> Шаг **6.0** (контракты событий + RabbitMQ + готовность Gateway) выполнен и закоммичен локально — **не слит**, ждёт человека (§2d). 6.1 — следующий шаг, только по команде человека.
> Пошаговое детальное состояние до компактирования (разделы 0–30) — `docs/history/current-state-20261203-snapshot.md`.
> План и открытые задачи — `IMPLEMENTATION_PLAN.md`; техдолг — `docs/TECH_DEBT.md`; ADR — `docs/adr/`; правила работы — `AGENTS.md`.

## 1. Кратко

- **3DPAINT** — веб-приложение для загрузки, просмотра и обработки 3D-моделей (GLB). Live-демо: `https://3dpaint.tw1.su/` (конфиг nginx/TLS демо **вне** репозитория, TD-16).
- Текущая архитектура (dev — Docker Compose, `infra/compose.yml` + `compose.override.yml`):
  - `frontend` — React 19 + Vite 7 SPA (TS strict, Three.js, TanStack Query), nginx-контейнер; OpenAPI-клиент генерируется из Models (`gen:api`).
  - `gateway` — ASP.NET Core + YARP (.NET 10): маршрутизация, валидация JWT по JWKS (5.4), rate limit, Origin/CSRF-проверки, body-лимит API 1 МБ, отдача `/spa/*` + `/assets/*`.
  - `auth` — ASP.NET Core Web API (.NET 10, ASP.NET Identity, свой PostgreSQL): `register`/`login`/`logout`/`me`, JWT RS256 (15 мин) + JWKS, refresh-ротация + lockout.
  - `models` — .NET 10 (бывш. монолит, преобразован на месте, ADR 0019): метаданные моделей (сущность `Model` + статус-машина), presigned-загрузка в S3, owner-check.
  - PostgreSQL (две БД: `auth`, `models`); S3-совместимое хранилище — SeaweedFS 4.54, бакет `userdata`.
  - `services/processing`, `services/ai`, RabbitMQ — **ещё не созданы** (Фазы 6+).
- Загрузка — **только presigned** (`create` → PUT в S3 из браузера → `complete`; ADR 0021 §11); multipart удалён в 5.5.
- **TEMP (до Фазы 6):** после `complete` модель сразу в `Ready` без обработки; превью — SVG-заглушка (TD-18), реальных превью/GLB-конвертации нет.
- Фазы 0–2, 4, 5 — завершены; **Фаза 3 (frontend)** — 3c.7b-3 слита (`ac0731b`), 3c.7b-4 (P7: 3D-сцена) отложен до после Фазы 6; **Фаза 6 (RabbitMQ + Processing) — в работе**: шаг **6.0** (контракты событий, брокер, права, готовность Gateway) выполнен (§2d, не слит); 6.1 — по команде человека. Фазы 6.5/7 — не начаты.

## 2. 3c.7b-2 (2026-12-03, слита в main 2026-12-08)

Ветка `step/3c7b2-library-shell`, от `main` tip `de057f5`. Область — **только внешний вид и каркас библиотеки**: P4 (sidebar/drawer) + P5 (карточка модели). Поведение, API, тексты, роутинг, 3D-сцена вьюера и upload-панель (P6/P7) — **не тронуты**. Ветка слита в `main` 2026-12-08 (merge `5c11719`, вместе с 3c.7b-2a + 3c.7b-2b).

Сделано (детали — `docs/history/phase-3-frontend.md`):

- **Токены (ADR 0022 «Поправка 3c.7b-2»)**: глобальные токены 3c.6 в `styles/tokens.css` заменены значениями legacy-дизайна: `--text #F1F4FF`, `--text-muted #9CA4BC`, `--glass-border rgba(255,255,255,0.11)`, `--danger #FF7B9F`, `--success #7CF4CA` (+ `--success-bright #84FFD2`), `--glass-panel rgba(255,255,255,0.04)`, `--glass-card rgba(18,20,30,0.46)`, `--glass-blur-card 18px`, `--radius-card 24px`, `--touch-target 2.75rem`; новый `--accent-bright #C084FC` — текст на soft-accent подложках (`--accent-strong` на `--accent-soft` = 4.06:1 < 4.5; бейдж Processing — 6.6:1, отклонение ради WCAG AA, зафиксировано в ADR 0022). Совпавшие `--auth-*` вынесены в глобальные — `auth.css` ссылается на общие.
- **P4 — каркас**: `features/library/Sidebar.tsx` + `library.css`; app-shell grid `320px / 1fr`; glass-сайдбар (профиль из `/api/me`, только реальные пункты навигации, «Выйти»); на ≤768px — sticky topbar + slide-in drawer (`role=dialog`, focus-trap, Esc/backdrop, `inert`).
- **P5 — карточка**: `features/library/LibraryCard.tsx` + `model-status.ts`; слот превью `16/10` (без layout shift), скелетон, `onError` → SVG-плейсхолдер в стиле legacy `ThumbnailService`; бейджи статусов Pending/Uploaded/Processing/Ready/Failed; тач-мишени ≥ 44px на `pointer: coarse`.
- **E2E**: новый `e2e/library-shell.spec.ts` (6 тестов); `design-a11y.spec.ts` (axe 0 serious/critical, Tab-порядок); `design-screenshots.spec.ts` → 5 новых кадров `3c7b2-library-{empty,models,error}-desktop` (1280×800) + `3c7b2-library-{models,drawer-open}-mobile` (390×844); `upload.spec.ts` — только локейторы; `helpers.ts` — `createPendingModel`, `setModelStatusDb` (прямой `psql` только на одноразовом e2e-стенде).
- **Размер**: `index` +3.01 kB gzip от 3c.6 (бюджет ≤ 15 kB); three-чанки не тронуты.

Проверено (2026-12-03):

| Команда | Результат |
|---|---|
| `cd frontend && npm run lint` / `npx tsc --noEmit` | 0 ошибок |
| `cd frontend && npx vitest run src` | 15 файлов / 159 тестов passed |
| `cd frontend && npm run build` / `npm run gen:api:check` | ✓; схема без изменений |
| `make test` | Models 81 + Gateway 111, 0 failed |
| `make e2e` | 80 passed, 0 failed |
| `make e2e-https` | 82 passed, 0 failed |
| `make check-prod` | PASS |
| `make screenshots` | 11 passed; 5 `3c7b2-*` добавлены, 22 `3c6-*` перегенерированы (смена глобальных токенов) |

**Статус (2026-12-08):** человек принял — слита в `main` (merge `5c11719`, вместе с 3c.7b-2a + 3c.7b-2b); пуш — за человеком.

## 2a. Bugfix 3c.7b-2a (2026-12-05, слита в main 2026-12-08)

Ветка `step/3c7b2a-auth-viewport-fix`, от tip 3c.7b-2 (`d342cbf`). Баг, найденный человеком: на `/spa/login` и `/spa/register` при зуме 100% — горизонтальный и вертикальный скроллбары без содержимого, фон выглядел сломанным; `/spa/library` — нормальный.

- **Корень**: decor-лампы `.auth-panel::before/::after` стояли с отрицательными сдвигами (`top/right: -50px`, `bottom: -100px; left: -60px`) и растягивали документ: при 1280×800 `scrollWidth 1330 / scrollHeight 900`, при 1920×1080 — `1970 / 1180` (CSS-ширина ≥ 769px, все зумы 0.8–1.5). Плюс `body { min-height: 100vh }` без `dvh`-каскада. Тесты были слепы: headless-Chromium в Playwright запускается с `--hide-scrollbars` — скроллбары не занимали layout-пространство (все 80 тестов зелёные).
- **Фикс** (CSS-only, `features/auth/auth.css` + `styles/index.css`): `.auth-page` — ровно `100vh`/`100dvh` + `overflow: clip`; лампы — **внутри** углов панели; `.auth-panel { overflow-x: clip; overflow-y: auto; overscroll-behavior: contain }` — внутренний вертикальный скролл только когда карточка не помещается (на 1280×400 — 285px скролла, документ 0×0); `.auth-shell { margin: auto }` — карточка по центру, при скролле прижата к верху; `.auth-visual { overflow: clip }` (+ исправлена скрытая специфичность mobile-правил brand/hero); `body` — `100dvh`-каскад. Flip, `inert`, reduced motion, axe — не тронуты.
- **Страж**: новый Playwright-проект `chromium-classic-scrollbars` (`ignoreDefaultArgs: ['--hide-scrollbars']`) + `e2e/viewport-overflow.spec.ts` (оба проекта): `scrollWidth <= clientWidth`, `scrollHeight <= clientHeight` у `documentElement` и `body` на 1280×800 / 1920×1080 / 390×844 для login, register, SPA-404, «модель не найдена», пустой библиотеки, библиотеки с моделью — в успокоенном состоянии (P5-скелетон при `isPending` — не цель стража). **До фикса: 4 failed; после: 6 passed.**
- **Кадры**: `docs/screenshots/3c7b2a-{login,register}-{desktop,wide,mobile}.png` (классический проект, `e2e/design-screenshots-3c7b2a.spec.ts`, пишет `make screenshots`) + архивные `3c7b2a-before-*.png` (из git, 3c.7b-2). `compare.html` — раздел 13 с числами. ADR 0022 «Поправка 3c.7b-2a». Все `3c6-*`/`3c7b2-*` перегенерированы: auth-кадры — из-за сдвига ламп (ожидаемо), библиотека — только текст случайных логинов (TD-42).
- **Проверено (2026-12-05)**: lint/tsc 0; vitest 159 passed; build (index JS 338.84 kB / gzip 106.24 kB — не изменился; CSS-only: +41 B gzip к базе 3c.7b-2); `gen:api:check` ✓; `make test` 81+111; `make e2e` 87 passed / 3 skipped / 0 failed; `make e2e-https` 89 passed / 1 skipped / 0 failed; `make check-prod` PASS. Замеры: 6 размеров × зумы 0.8–1.5 — везде 0×0 перебор; короткие окна — внутренний скролл панели, документ 0×0.

**Статус (2026-12-08):** человек принял — слита в `main` (merge `5c11719`).

## 2b. Bugfix 3c.7b-2b (2026-12-08, слита в main)

Ветка `step/3c7b2b-auth-seam-fix`, от tip 3c.7b-2a (`5f9a3e5`). Баг, найденный человеком: на экране входа/регистрации на границе 60% (левый край панели с карточкой) видна вертикальная полоса-шов — фон справа от границы выглядит «чужим» (подозревали `.auth-scene`; он пустой и прозрачный — не причём).

- **Корень** (пиксельный A/B, 1280×800, сумма RGB-разниц по обе стороны x=768, шкала 0–765): после 3c.7b-2a `.auth-panel` — контейнер внутреннего скролла (`overflow: clip`), и её левый край — ровно граница 60%: всё, что рисуется в панели, обрезается там. Neon-лампы (`::before/::after`) и тень карточки (`--shadow-card`, blur 90px) стояли в панели — cyan-лампа давала жёсткую полосу (y=720: слева (12,21,26), справа (8,53,60)), тень — второй мягкий шов. A/B: baseline **71**; тень off — 94; cyan-лампа off — 16; всё декор off — 4 (ровно фон).
- **Фикс** (CSS-only, выбор человека: перенос ламп + вариант (b) по тени): (1) лампы переехали из `.auth-panel` на полновьюпортный `aria-hidden`-слой `.auth-lamps` (первый ребёнок `.auth-page`, `inset: 0; z-index: 0`) — обрезаются только краями экрана, свечение проходит через границу непрерывно; позиции зеркалят старые углы панели по брейкпоинтам (desktop: cyan `left: 60%; bottom: 0`, purple `top: 0; right: 0`; tablet: purple `top: 40vh`, cyan `left: 0`; mobile: углы экрана). (2) тень карточки — новый **auth-only** токен `--auth-shadow-card` (blur **70px** вместо 90px), hover 100px → **78px** (тот же коэффициент); глобальный `--shadow-card` не тронут (им пользуются карточки библиотеки).
- **Страж**: `e2e/auth-seam.spec.ts` (проект `chromium`): лампы — на `.auth-lamps`, а не в `.auth-panel::before/::after` (`content: none`); blur внешней тени `.auth-shell` ≤ 70px в покое, ≤ 78px на hover. Пиксельных замеров нет намеренно (`sharp` — только транзитивная зависимость). **До фикса: 2 failed; после: 2 passed.**
- **Замеры после фикса** (устоявшееся состояние): login/register 1280×800 — max Δ**20** (dx=1, нижняя половина карточки — согласованный trade-off варианта (b); в верхней половине пиксели по обе стороны границы совпадают точно); таблэт 900×1000 на 40vh-линии — Δ13 (уровень фона). На канонических кадрах: `3c7b2b-before-*` — Δ71, перегенерированные `3c7b2a-*` — Δ20.
- **Кадры**: `docs/screenshots/3c7b2b-before-{login,register}-{desktop,mobile}.png` — архивные «до» (из git, кадры 3c.7b-2a со швом); `3c6-*`/`3c7b2-*`/`3c7b2a-*` перегенерированы фиксированным билдом (`make screenshots`: auth-кадры — переезд ламп, библиотека — случайные логины, TD-42). `compare.html` — раздел 14. ADR 0022 «Поправка 3c.7b-2b».
- **Проверено (2026-12-08)**: см. таблицу ниже в отчёте шага (`docs/history/phase-3-frontend.md`); бандл к базе 3c.7b-2a: CSS +212 B raw / +36 B gzip, index JS +59 B raw / +12 B gzip, ViewerPage без изменений.

**Статус (2026-12-08):** человек принял («багфикс принят, проблема решена») — слита в `main` (merge `5c11719`).

## 2c. Шаг 3c.7b-3 (P6: upload drawer) (2026-12-09, закоммичен, не слит)

Ветка `step/3c7b3-upload-drawer` (от `main` tip `490682f`). Область — только **оформление и способ открытия загрузки**; поведение presigned-флоу, API, тексты ошибок, лимиты, очередь (до 2 одновременно), отмена/повтор, hidden-model-ids — **не изменены**.

- **Очередь на уровне страницы**: `UploadProvider` (`features/upload/upload-context.tsx`) владеет `UploadQueue`, `GET /api/config`, hidden-model-ids и картой `stageById`; `UploadPanel` стал видом без своей очереди. `UploadQueue.getModelId` — публичный id модели (живой/финальный).
- **Drawer**: desktop — колонка 420px справа; ≤768px — bottom-sheet `max-height:88dvh`; `role=dialog aria-modal`, Esc/backdrop/кнопка, focus-trap, возврат фокуса на триггер, `inert` фона; анимация входа — только `transform/opacity` (+ reduced-motion).
- **Триггеры**: пункт «Загрузить» в сайдбаре (сначала закрывает мобильное меню) и кнопка в мобильной шапке; счётчик активных — бейдж **справа от кнопки** (вне кнопки) + `aria-label`.
- **Drop-zone + глобальный DnD**: drop-zone (кнопка «Выбрать файл» → скрытый focusable `input`, `accept` из конфига); оверлей только при `Files` в `dataTransfer.types`, счётчик dragenter/dragleave, сброс → открыть drawer + очередь.
- **Pipeline**: 4 стадии (Подготовка → Загрузка NN% → Проверка → Готово), список стадий — задел под «Обработка»; ошибка помечает стадию; `role=progressbar` + `aria-valuenow/valuetext`; один throttled `role="status"` (≤1/с), список не `aria-live`; заливка — `transform: scaleX`.
- **Найдено гвардами и исправлено**: `.app-shell { overflow: clip }` (кадры входной анимации drawer'а растягивали документ на +296px); `opacity:0.7` у отменённой строки ронял AA-контраст; бейдж внутри подписанной кнопки — axe serious `label-content-name-mismatch`; ссылка на вьюер давала `/spa/spa/models/...` (лишний префикс при `basename=/spa`); удалён мёртвый CSS `.upload-item*`/`.upload-progress*` из `index.css`.
- **Страж'и**: `e2e/upload-drawer.spec.ts` (6 тестов), `viewport-overflow.spec.ts` (+drawer/мобильная панель/оверлей), axe на панели (пустая/все стадии/ошибка), Tab-порядок/тач-мишени; `upload.spec.ts` переписан под drawer (8 тестов).
- **Кадры**: `3c7b3-drawer-empty-desktop`, `3c7b3-drawer-queue-{desktop,mobile}`, `3c7b3-drag-overlay-desktop`; архив «до» — `3c7b3-before-*` (из git, встроенная панель); `compare.html` — раздел 15.
- **TD-42 закрыт** (фиксированные логины + `caret: 'hide'`); **TD-43** — измеренный остаточный шум растеризации (`changed(>7)≈1.1–1.4k px`, `avgD≤0.11` на статичных кадрах; mid-flip — 11.5k px).
- **Бандл** к базе 3c.7b-2b (gzip -9, по собранным артефактам): CSS 29,517 → 34,295 B (+660 B), index JS 338,896 → 345,795 B (+1,734 B), ViewerPage без изменений — +2.3 kB gzip (бюджет ≤15 kB).
- **Инфраструктура**: `make verify` / `make verify-full` (`scripts/verify.sh`, компактный stdout, полные логи в `.tmp/`, проверка чистоты дерева); в раннере тип-чек — `tsc -b` (`tsc --noEmit` в этом проекте молча ничего не проверяет).
- **Проверено (2026-12-09, `make verify-full` = PASS)**: lint/tsc 0; vitest 169 (17 файлов); build ✓ (index JS 345.80 kB / gzip 107.98 kB); `gen:api:check` ✓; `make test` — Models 81 + Gateway 111; `make test-auth` — 32; `make e2e` — 99 passed / 3 skipped; `make e2e-https` — 101 passed / 1 skipped; `make check-prod` — PASS; `make screenshots` — 12 passed / 1 skipped.

**Ждёт человека:** принять и слить `step/3c7b3-upload-drawer` в `main` (пуш — человек); визуально подтвердить кадры `3c7b3-*` и раздел `#s-7b3` в `compare.html`. 3c.7b-4 — до после Фазы 6.

## 2d. Шаг 6.0 (контракты событий + RabbitMQ + готовность Gateway) (2026-12-09, закоммичен, не слит)

Ветка `step/6.0-broker-contracts` (от `main` tip `ac0731b`). Область — инфраструктура Фазы 6 без потребителей: контракты событий, брокер и права, семантика готовности Gateway, чистка одноразовых инструментов. Поведение приложения не меняется (ни один сервис пока не публикует и не читает события).

- **Контракты (источник истины — JSON Schema)**: `contracts/events/{model-uploaded,model-processed,model-processing-failed}.schema.json` (draft 2020-12, `additionalProperties: false`, общие поля `eventId`/`correlationId`/`occurredAt`/`schemaVersion` + payload из ARCHITECTURE §7.1) + валидные примеры в `contracts/events/examples/`; C#-записи в `contracts/dotnet` (`ThreePaint.Contracts.Events`, точные camelCase-имена через `[JsonPropertyName]`, `BoundingBox(min,max)`).
- **Брокер**: `rabbitmq:3.13-management` в `infra/compose.yml` (AMQP 5672 НЕ публикуется), management UI — только dev-override и только loopback (`RABBITMQ_MGMT_PORT`); в prod-профиле портов нет (`make check-prod` это проверяет). Definitions рендерятся one-shot сервисом `rabbitmq-defs` из шаблона значениями из `infra/.env` — пароли в репозиторий не попадают.
- **Права (наименьшие)**: `admin` (тег `administrator`, UI/ops), `models` и `processing` — без тегов, configure/write/read только на свои очереди и event-обменники; `guest` выключен. Проверено живьём: импорт definitions (4 очереди, 5 bindings, политика `dlq-retention`), vhost `3dpaint`, DLX-привязки, 401 на management API для сервисного пользователя.
- **Готовность Gateway**: `/health/ready` = апстримы отвечают И JWKS Auth был получен хотя бы раз (проверка `auth-jwks`, **латируется** — недоступность Auth после первого успеха не даёт 503); `/health/live` без зависимостей; стенды ждут именно `/health/ready` (+4 теста, Gateway 115).
- **Чистка**: `tools/orphan-cleanup.py` и harness удалены ещё в 5.5 (подтверждено проверкой); устаревшая формулировка «`DropUsersAndPersons` создана, не применена» в §4 исправлена (применена в 4.3c.2b).
- **ADR 0023** — топология (vhost, обменники по типу события, очереди инбоксов и DLQ, права, retry 3 попытки + DLQ без delayed-плагина, raw JSON, Outbox-требование) + семантика готовности.
- **Проверено (2026-12-09)**: `make test` — Models 81 + Gateway **115** (0 failed); контракты — .NET-сборка без предупреждений + round-trip сериализации; брокер — живые проверки через management API (см. выше); `make verify-full` — PASS (см. §7).

**Ждёт человека:** принять и слить `step/6.0-broker-contracts` в `main`. 6.1 (Outbox + консьюмеры + фейковый процессор + SPA-polling) — только по команде человека.

## 2e. Шаг 6.1 (Outbox, консьюмеры, Processing worker, SPA) (2026-12-09, закоммичен, не слит)

Ветка `step/6.1-outbox-consumers` (от `main` tip `aead322` = merge 6.0). Это первый шаг, где **меняется поведение**: загрузка больше не финализируется синхронно, а проходит через брокер и воркер обработки.

- **Контракт и сериализация.** MT публикует/читает «сырой» JSON (`UseRawJsonSerializer` + `UseRawJsonDeserializer`), иначе aio-pika не разбирает конверт MT; record'ы в `contracts/dotnet` несут ДВА атрибута имён (`JsonPropertyName` + `JsonProperty`), т.к. raw-сериализатор MT работает через Newtonsoft. Python-издатель ставит заголовок `MT-MessageType` = `urn:message:ThreePaint.Contracts.Events:<Event>`; единственный источник — `contracts/events/message-types.json`, сверяется тестами с обеих сторон (C# reflection ↔ pytest).
- **Models (+ messaging).** MassTransit **8.5.12** (Apache-2.0; 9.x коммерческий — ADR 0023, поправка 6.1 (2)), EF Outbox (`OutboxMessage/OutboxState/InboxState`, `QueryDelay 1 c`), свой маркер идемпотентности `ProcessedEvents(event_id PK)`; событие `ModelUploaded` пишется **в одной транзакции** со сменой `Uploaded→Processing`; консьюмеры `ModelProcessed`/`ModelProcessingFailed` применяют изменения в одной транзакции с маркером. Новые таблицы — миграция `20261209084333_ModelOutboxAndProcessedEvents` (пин `MODELS_MIGRATE_TARGET` поднят на неё).
- **Новые эндпоинты.** `GET /api/me/models/{id}` нет; добавлен **`POST /api/models/{id}/retry`** (200/404/409; условный UPDATE по `(status, updated_at)` ⇒ два параллельных retry публикуют ровно одно событие; неретраибельные коды `not_glb|size_mismatch|file_too_large|limit_exceeded` → 409 с `failureCode`).
- **Машина статусов.** Добавлены `Processing→Uploaded` (retry зависшего) и `Uploaded→Failed` (постановка в очередь не удалась — иначе модель навсегда застревала в `Uploaded`).
- **Фоновая задача.** `StaleProcessingCleanupWorker` (интервал `PROCESSING_SWEEP_INTERVAL_SECONDS=300`) переводит модели, провисевшие в `Processing` дольше `PROCESSING_TIMEOUT_MINUTES=30`, в `Failed` c кодом `processing_timeout` (условный UPDATE по `status` + дедлайну; retry после этого — 200).
- **Processing worker** (`services/processing`, Python 3.12, uv, non-root, `/health`, лимиты недоверенного входа): consume `processing.inbox` вручную (ack после записи результата, `InvalidEventError` → DLQ без requeue, прочие ошибки → `*Failed` + DLQ). При `PROCESSING_FAKE=true` (default в 6.1) кладёт в S3 копию оригинала `{owner}/{model}/processed/model.glb` и PNG-превью 256×256 `{owner}/{model}/preview/preview.png` (stdlib zlib/struct), публикует `ModelProcessed` с `vertexCount=8`, `faceCount=12`, `boundingBox` min/max. Лимиты: `PROCESSING_TIMEOUT_SECONDS=300`, `MAX_PROCESSING_BYTES=268435456`, `MAX_POLYGONS=2000000`; коды ошибок `file_too_large|timeout|renderer_unavailable|processing_error|limit_exceeded`.
- **Удалённая модель.** `ModelProcessed` для несуществующей модели consume'ится (маркер коммитится) и удаляет артефакты из S3 — сообщение не зацикливается.
- **SPA.** `useModelPolling` в `LibraryPage` (опрос, пока есть `Uploaded/Processing`; стоп в терминальных, пауза при `document.visibilityState === 'hidden'`); стадия «Обработка» в пайплайне панели загрузки (после complete, до Ready/Failed, ошибка помечает стадию); карточка: бейдж `Uploaded/Processing` с пульсацией (отключается `prefers-reduced-motion`), реальное превью `thumbnailUrl` (`img loading=lazy` + fallback), причина ошибки и кнопка «Повторить» (сервер решает ретраибельность).
- **TEMP-режим.** `MODELS_FINALIZE_WITHOUT_PROCESSOR=true` (по умолчанию `false`; включён только на стенде интеграционных тестов Models) сохраняет синхронный finalize 5.2 и полностью отключает messaging. Удаляется в 6.3.
- **Проверено (2026-12-09).** `make test-models` — **99** тестов (в т.ч. постоянные: Outbox-атомарность + «брокер лежит, событие доставляется после запуска», идемпотентность консьюмера, откат маркера вместе с обновлением модели, удалённая модель, гонка retry, неретраибельный 409, таймаут-свип); `make test` — Models 99 + Gateway 115; pytest processing — **28**; frontend vitest — **178**; e2e — **104 passed / 3 skipped** (новый `processing.spec.ts`: upload → Обработка → Готово с реальным превью, остановленный воркер, 422 + retry, удаление во время обработки); живой сквозной прогон на стенде: `complete` → `Processing` → ~3 c → `Ready` с `glb_object_key`/`preview_object_key` и `thumbnailUrl`.

**Ждёт человека:** принять и слить `step/6.1-outbox-consumers` в `main`. 6.2 (реальный рендер + измерение характеристик модели) и 6.3 (удаление TEMP-режима) — только по команде человека.

## 2f. Шаг 6.2 (реальный процессор: разбор, рендер, песочница) (2026-12-09, закоммичен, не слит)

Ветка `step/6.2-processing-real` (от `main` tip `705f17a` = merge 6.1). Цель — заменить фейковый процессор реальным, не меняя контракт событий. Выбор инструментов — измерением (ADR 0024).

- **Пререквизиты (3 коммита):** `ip_range` для динамических адресов app-network (`172.28.0.0/25`, фиксированные IP — вне диапазона; `make e2e-https` 3 прогона подряд зелёные) + `docker pause/unpause` вместо stop/start для воркера; **TD-47** (`ModelDto.failureCode`, SPA скрывает «Повторить» для неретраибельных кодов, список — `contracts/events/failure-codes.json`, сверяется тестами с `ModelRetryService.NonRetryableCodes`); **TD-46** (`/api/config` отдаёт `processingTimeoutSeconds`, SPA больше не держит свою константу).
- **Контракт:** `ModelProcessed.hasUv` — опциональное поле (Models не падает без него, значение пишется в `Model.has_uv`); `contracts/events/failure-codes.json` — единый список кодов и их ретраибельности.
- **Разбор GLB — собственный stdlib-парсер** (`services/processing/src/processing/glb.py`): заголовок/чанки/границы/`extensionsRequired`/запрет `uri` в буферах и изображениях + лимиты (вершины, полигоны, меши, материалы, текстуры, их размер и разрешение, глубина узлов, размер JSON-чанка, циклы в графе узлов). Измерение на 500k-сфере: 7.3 мс / 10.8 MiB против 26 мс / 21 MiB (`pygltflib`) и 14 мс / 26 MiB (`trimesh`); pygltflib не декодирует Draco, trimesh не умеет Meshopt (ADR 0024, таблица).
- **Рендер — headless Chromium + three.js 0.187 (SwiftShader) через CDP** (`sandbox.py`, `assets/render.html`): тот же код/версия, что во вьюере (фон `#0d0d12`, hemisphere+directional, камера по bbox), локальные декодеры Draco/Meshopt, WebP 512×512. Локальный HTTP-сервер отдаёт только `index.html`, `three/**`, `draco/**` и файл модели; Chromium запускается с `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`, `--no-sandbox` (zygote-песочница в контейнере не стартует — TD-49), лимитом heap и жёстким таймаутом.
- **Песочница:** разбор — в дочернем процессе с `RLIMIT_AS` (`PARSER_MEMORY_LIMIT_MB`, 512 МБ); рендер — в отдельном процессе, убиваемом по `PROCESSING_TASK_TIMEOUT_SECONDS` (120 с прод / 240 с стенд) вместе с группой процессов; один автоматический повтор, если Chromium упал на старте (наблюдалось под нагрузкой). Контейнер: `read_only`, tmpfs `/tmp` и `/dev/shm`, `cap_drop: ALL`, `no-new-privileges`, `cpus 4`, `mem_limit 3g`, `pids_limit 512`, сеть `processing-net` (`internal: true`; в ней только `storage` и `rabbitmq`). SeaweedFS вынужден слушать все интерфейсы (`-ip=0.0.0.0`) — иначе он привязывается к одному IP и воркер не видит S3 во второй сети.
- **Коды ошибок:** `not_glb`, `corrupt`, `limits_exceeded`, `unsupported_extension` (с именем расширения), `unsupported_compression`, `timeout`, `render_failed`, `internal`; плохой файл → `ModelProcessingFailed` + `ack`, невалидное сообщение → DLQ.
- **Артефакты:** `{owner}/{model}/processed/model.glb` (копия исходного) и `{owner}/{model}/preview/preview.webp`; `ack` только после записи обоих и публикации результата; повторная доставка перезаписывает те же ключи (идемпотентность проверена тестом).
- **Метрики в лог:** `download_ms`, `parse_ms`, `render_ms`, `upload_ms`, `total_ms`, `input_bytes`, счётчики, `result`; `PROCESSING_PREFETCH=1`.
- **Проверено (2026-12-09):** pytest processing — **34** теста (все синтетические модели: куб, 500k-сфера, PNG-текстура, Draco, Meshopt, битый, внешний URI → в т.ч. «внешний URI не делает сетевых запросов», kill по таймауту и по памяти, идемпотентность); нагрузочно — 21 последовательная загрузка (**21/21 `Ready`**, ~2.3 с на модель) и 8 параллельных (**8/8 `Ready`**); реальные превью — 239 оттенков у куба (Pillow, тест); `make e2e` — **106 passed / 3 skipped**, `make e2e-https` — **108 passed / 1 skipped**; `make verify-full` — PASS.

**Ждёт человека:** принять и слить `step/6.2-processing-real`. 6.3 (удаление TEMP-режима `MODELS_FINALIZE_WITHOUT_PROCESSOR`) — только по команде.

## 2g. Шаг 6.3 (финализация Фазы 6: ассеты, TEMP, наблюдаемость, RUNBOOK) (2026-12-12, ПРОВЕРЕН)

Ветка `step/6.3-finalize-processing` (от `main` tip `8901e22` = merge 6.2).

- **Ассеты:** `assets/three` убраны из git; образ собирает их build-stage'ом (`npm ci` по `frontend/package-lock.json`, копия в `/app/three-assets`, `THREE_ASSETS_DIR`), локально — `services/processing/scripts/sync-three-assets.mjs`. `scripts/check-three-version.mjs` (в `make verify`) и pytest-тест падают при расхождении версий frontend/processing. Сеть нужна только на сборке образа.
- **TEMP удалён:** `MODELS_FINALIZE_WITHOUT_PROCESSOR`, `ISynchronousFinalizer`/`SynchronousFinalizer`, `NotConfiguredModelEventPublisher`, серверный SVG-превью (`CreatePreviewForModelAsync`/`CreateAndUploadThumbnailAsync`). Стенд Models-тестов: собственный broker + `TestProcessor` (применяет эффекты воркера: артефакты, статистика, Ready) вместо флага; `ModelMessagingTests` снимает регистрации MassTransit и ставит свой in-memory bus.
- **Коды:** `contracts/events/failure-codes.json` — источник истины по ретраибельности; сверяется C#-тестом (`ModelRetryService.NonRetryableCodes`), vitest и pytest; постоянные коды → нет кнопки «Повторить» (409 на API), временные → кнопка есть.
- **Наблюдаемость:** `/health/ready` Processing отдаёт `broker`, `s3`, `three_version`, `renderer_assets`, `metrics` (processed/failed/failed_by_code/average_ms/tasks); раз в `PROCESSING_METRICS_INTERVAL_SECONDS` — строка `event=processing_metrics`; логи задач содержат `modelId`+`correlationId`; `make queues` (dev-only, management API, глубина inbox+DLQ), `make audit-storage` (отчёт S3↔БД, ничего не удаляет), защитный клапан `PROCESSING_MAX_TASKS`.
- **Документы:** `docs/RUNBOOK.md` (диагностика, DLQ, повтор, лимиты, сироты, реплики, безопасность), поправки в ADR 0023/0024, README.
- **Проверено (после восстановления NuGet, 2026-12-12):** `make warm-nuget` (явная команда, отдельный общий кэш); `make test-models` **100/100**; `make test` — Models 100 + Gateway 115; `make test-auth` 32/32; `make acceptance` **7/7** (тонкий стенд, свежие тома); нагрузка **60 подряд — 60/60 Ready** (avg 2.4 с, max 4.2 с, 0.4 модели/с), **10 параллельно — 7/7 Ready** (ещё 3 удалены во время обработки, `DELETE 204`), память Processing 56.8 → 71.9 MiB за 45 задач, пик 215.6 MiB в параллельном залпе, глубина `processing.inbox` ≤ 1, ошибок и DLQ нет, аудит хранилища после удаления во время обработки — **0 сирот / 0 missing**; `make verify-full` **PASS** (frontend 196, processing 35, Models 100, Gateway 115, Auth 32, e2e 106/3 skipped, e2e-https 108/1 skipped, check-prod).
- **Что вскрыл первый настоящий прогон .NET:** NU1903/NU1902 на транзитивных пакетах (`Microsoft.Bcl.Cryptography` 10.0.2, `Microsoft.AspNetCore.Identity.EntityFrameworkCore` 10.0.0) — запинены на 10.0.16, Auth выровнен на ту же патч-линию (Npgsql остаётся 10.0.4: 11.x требует net11); `PresignedUploadTests` ожидал `Ready` из ответа `complete()` (он только ставит в очередь — теперь ждёт `Processing`, а `Ready` проверяет через detail); `ParallelComplete` гонял сам себя — добавлен `TestProcessor.DrainUntilAsync`.
- **Найдено в приёмке:** `tools/acceptance.sh` не включал свой origin в `S3_CORS_ORIGINS` (браузер не мог читать GLB/превью из S3), `e2e/helpers.ts` хардкодил проект `3dpaint-e2e`, `audit_storage.py` читал только `infra/.env` и считал `Failed`-строку без объекта аномалией (а `complete()` удаляет объект отклонённой загрузки намеренно). Всё исправлено; destructive-сценарии вынесены после аудита.

**Ждёт человека:** принять ветку, восстановить доступ к nuget.org и прогнать `make test-models` + `make verify-full`; затем `make acceptance`.
## 2h. Шаг 3c.7b-4 (живая 3D-сцена входа, P7) — 2026-12-09

Ветка `step/3c7b4-auth-scene` (от `main` = merge 6.2).

- **Ассет**: `frontend/public/assets/models/auth-object.glb` — 209 KB (было 3648 KB в истории: −94.4%). Оптимизатор `frontend/scripts/optimize-auth-object.mjs` (gltf-transform + sharp, dev-only): текстуры 1024 PNG → 512 WebP, геометрия Meshopt; URL версионирован контент-хэшем (`src/generated/auth-model-version.ts`, `--check` в `make verify`). Исходник — только в истории git. До/после: `docs/screenshots/3c7b4-glb-before-after.png`.
- **Статичный кадр**: `frontend/public/assets/models/auth-scene-fallback.webp` (~9 KB), генерируется `npm run gen:auth-still` (реальный кадр сцены из headless-браузера).
- **Сцена**: `frontend/src/features/auth/scene/auth-scene-renderer.ts` (порт `auth-visuals.js`), `scene/quality.ts` (менеджер качества, 14 unit-тестов), `scene/effects.ts` (localStorage), `AuthScene.tsx` (lazy, собственный canvas, диагностика для e2e), `EffectsToggle.tsx` (Авто/Вкл/Выкл). `AuthPage.tsx` грузит сцену после первого кадра формы и рисует статичный кадр сразу.
- **Тесты**: vitest 215 (19 новых: качество, effects, probes, компонент), e2e `auth-scene.spec.ts` (живая сцена по пикселям через `chromium-webgl`, реакция на ввод, fallback без WebGL, «Эффекты: Выкл» + reload, 10 заходов без утечки), `design-screenshots-3c7b4.spec.ts` (6 кадров).
- **Инфра/док**: Playwright-проект `chromium-webgl` (SwiftShader), `VITE_E2E_DIAGNOSTICS` как build-arg стенда, `scripts/verify.sh` (guard ассета + `VERIFY_SKIP_DOTNET`), `npm run screenshots` включает 3c7b4-кадры; обновлены PORT_PLAN (P7/P8 ✅), ADR 0022 (поправка 3c.7b-4), ASSETS.md, README.
- **Проверено без .NET**: tsc, eslint, vitest, сборка, e2e 3c7b4 (5 passed/3 skipped), скриншоты, guard ассета. **Не проверено:** `axe`/`viewport-overflow` в полном прогоне и `make screenshots` на стенде — нужен `make test`/стенд (NuGet, TD-51).

## 2i. Шаг 3c.7b-4a (доработки сцены и формы входа) — 2026-12-09

Ветка `step/3c7b4a-scene-polish` (от `step/3c7b4-auth-scene`, без .NET).

- **Свет и композиция**: `RoomEnvironment` + PMREM (внутри `three/examples`, без внешних файлов) с `envMapIntensity` по стадиям (`0.06..0.5`), свет ×1.15 к legacy; модель уменьшена и сдвинута над hero-текстом (`0 px²` перекрытий на 1280/1920/1366). Металл: p50 `8 → 54`, p90 `43 → 138`, p99 `63 → 227`.
- **Форма входа/регистрации**: мобильный тумблер «Эффекты» в углу сцены (≥44px, без перекрытий), стилизованное нативное поле даты (`color-scheme: dark` + `accent-color`; проверено на Chromium, Firefox/Safari — см. отчёт), ошибки полей списком (`aria-describedby`), локальный индикатор силы пароля (`password-strength.ts`, 4 уровня по минимуму 10 символов, `aria-live="polite"`, отправку не блокирует), подписи отправки «Входим…» / «Регистрируем…» с `aria-busy` и защитой от двойной отправки.
- **Тесты**: vitest **215** (6 тестов силы пароля + 3 теста формы), e2e `auth-polish.spec.ts` + `auth-scene.spec.ts` (axe 0 serious/critical на обеих сторонах при живой сцене), `design-screenshots-3c7b4a.spec.ts` (10 кадров + сводка `3c7b4a-stages-before-after.png`), overflow 0 на 1280/1920/1366/390.
- **Проверено без .NET**: `VERIFY_SKIP_DOTNET=1 make verify` + локальные Playwright-прогоны. Полный `verify-full` и проверка на Firefox/Safari ожидают стенда/NuGet.

## 2j. Шаг 3c.7b-4b (положение сцены входа по legacy-эталону) — 2026-12-12

Ветка `step/3c7b4b-scene-layout` (от `step/3c7b4a-scene-polish`).

- **Эталон положения** — `docs/screenshots/legacy/legacy-auth-login-1280.png`: крупная модель в верхней половине визуальной колонки. Измерено одним методом (bbox непрозрачных пикселей; для PNG эталона — силуэтные края + исключение блоков разметки): эталон bbox x 0.216–0.732, y 0.140–0.652 колонки, центр (0.474, 0.396).
- **Воспроизведено**: `ANCHOR_NDC_X=-0.115`, `ANCHOR_Y=-1.06`, `MODEL_SCALE=8.6`, начальный поворот 0.65 рад; новое bbox x 0.220–0.724, y 0.126–0.614, центр (0.473, 0.371) — все отклонения ≤10 % (y0 на границе), ширина −1.6 %, высота −5.1 %.
- **Hero внизу**: на ≥769px абсолютно (`left/right 3.5rem`, `bottom 28px`) — 28px на 1280×800, 1366×768, 1920×1080 (e2e-guard).
- **Тумблер «Эффекты»**: на ≥769px в правом верхнем углу визуальной колонки (на линии бренда) — больше не в потоке и не пересекает hero; на ≤768px — в углу сцены (≥44px).
- **Узкие окна**: 769–1024px (полоса 40vh) — объект `pivot.scale 0.6` вверху, hero ограничен `clamp(1.5rem,3.4vw,2.4rem)`; телефоны — `pivot.scale 0.5` по центру верхней полосы. Перекрытий 0 на 769/900/1024/1280/1366/1920 и 390×844.
- **Артефакты**: статичный кадр перегенерирован, кадры `3c7b4b-*` (desktop/tablet/mobile/register + три высоты), `3c7b4b-reference-vs-new.png`; кадры `3c7b4a-*` заменены (до/после стадий 4a сохранён в `3c7b4a-stages-before-after.png`); compare.html §15, ADR 0022 поправка 4b.

## 2k. Шаг 6.5a (Paint, срез 1) — 2026-12-13, срез 1 закрыт (TD-53/TD-52 закрыты)

Ветка `step/6.5a-paint-slice1`.

- **Models:** `ModelTexture` (версии, `Pending/Applied/Superseded/Failed`, ключ `{owner}/{model}/textures/v{N}/baseColor.png`), миграция, API `GET/POST /api/models/{id}/textures`, `POST .../{version}/complete`, `GET .../{version}/download-url`; проверки: `hasUv`, статус `Ready`, `baseVersion` → 409 `texture_version_conflict` (+`currentVersion`), лимиты (`MAX_TEXTURE_DIMENSION` 2048, `MAX_TEXTURE_UPLOAD_BYTES`), проверка PNG-подписи и IHDR по Range-чтению, квоты Pending, IDOR → 404; `complete()` в одной транзакции: предыдущая версия → `Superseded`, новая → `Applied`, Outbox `TextureUpdated`, модель → `Processing`; ретенция (`PAINT_KEEP_VERSIONS`, свип Pending/Superseded, оригинал не удаляется); `IUserLimits` (единый тариф из конфигурации).
- **Контракт:** `texture-updated.schema.json` + пример + C# record + pydantic; `message-types.json`, тесты конформанса (C#/pytest); топология брокера: обменник `TextureUpdated`, биндинг в `processing.inbox`, права пользователей `models`/`processing`; коды `texture_target_missing`/`texture_invalid`/`texture_rebuild_failed`.
- **Processing:** консьюмер `TextureUpdated` (только stdlib): скачивает оригинальный GLB и PNG, подменяет baseColor (retarget существующего image на новый bufferView, материал и sampler не меняются), пересобирает GLB, рендерит превью тем же sandbox, публикует `ModelProcessed`; ошибки → `ModelProcessingFailed` с кодами. 40 pytest.
- **Frontend:** `features/paint/engine.ts` — чистый движок (UV→тексел, круглая кисть с hardness/opacity, интерполяция штриха, dirty-rect, undo/redo снимками с бюджетом 40 МБ, ластик к исходным пикселям версии), 15 unit-тестов; `surface.ts` — **одно полотно на сессию**: создаётся в `start()` (не в эффекте), переезжает только на новый GLB, `flush` по dirty-rect, `exportPng()` сбрасывает отложенный dirty-rect и экспортирует тот же canvas (инвариант закреплён `surface.test.ts`, 5 тестов), `dispose()` не обнуляет canvas; панель кисти (цвет+пресеты, размер/жёсткость/прозрачность, ластик, undo/redo, «Сохранить», история версий, индикатор несохранённого, `beforeunload`), кнопка «Рисовать» (только `Ready` + `hasUv`), клавиатура Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y, reduced-motion; сессия ведёт `baseVersion` (при `start()` читает список версий, после сохранения — новая версия), поэтому несколько сохранений подряд не упираются в 409.
- **TD-53 закрыт (2026-12-13).** Причина «белого PNG» — не в связке «движок → canvas» (измерено: в момент экспорта canvas содержал 417 376 непустых текселя, 36 760 красных, `texture.image === canvas`; PNG в S3 — те же пиксели), а в двух местах: (1) Processing *добавлял* новый baseColor image вместо замены (`73a3f06`) — превью рендерило старую белую текстуру; (2) e2e-тест ставил цвет кисти через `input.value`, что React-контролируемый input игнорирует (штрих сохранялся в цвете по умолчанию). Структурная правка жизненного цикла полотна сделана и покрыта тестами (см. поправку 6.5a в ADR 0010).
- **TD-52 закрыт (2026-12-13).** `make verify-full` сам управляет стендами: для `gen:api:check` поднимает только `models`+`auth` (если dev-стек не поднят) и гасит их; перед `e2e`/`e2e-https` останавливает dev-стек и восстанавливает после, если он был запущен; `E2E_WORKERS` по умолчанию 2. Два тайминг-зависимых теста сделаны детерминированными (`ParallelComplete_ProducesSingleReadyModel` — ожидание состояния с бюджетом 30 с; `upload.spec.ts` «an expired session» — ждёт первого рендера списка до очистки cookie).
- **Проверено:** `make test-models` 124/124, `make test` (Models 124 + Gateway 115), `make test-auth` 32/32, processing ruff+pytest 41, frontend vitest **267** (26 файлов; +5 `surface.test.ts`, +5 `usePaint.test.tsx`), `tsc`, eslint, `gen:api:check`, `make verify-full` **PASS** (6.5a — три раза подряд; 6.5c-1 — ещё раз), e2e **149 passed / 7 skipped** (156 собрано; 2 воркера; +3 `paint-multi`, +5 `paint-ui`, +6 `native-controls`), e2e-https **151 passed / 5 skipped** (включая `paint.spec.ts` 4/4 и кадры `paint-*` на 1280×800/768×1024/390×844), `make acceptance` **10/10** (сценарии «рисование и сохранение», «версии/скачивание», «мультиматериал»), нагрузка **20/20** сохранений на 1024² и 20/20 на 2048² (замеры — в поправке 6.5a ADR 0010), кадры `docs/screenshots/paint-{panel,stroke,saved}.png`.
- **6.5b (2026-12-13, ветка `step/6.5b-paint-polish`):** экспорт PNG синхронным `toDataURL` (TD-54: `canvas.toBlob` в headless-стенде стоил фиксированную ~1 с на любой размер и до ~7 с под нагрузкой) — «Сохранить» 230 мс вместо 1636, кодирование 18 мс вместо 1045 на 1024²; пока идёт проверка текущей версии, кнопка «Сохранить» отключена (`saveButtonState === 'version-pending'`, «Проверяем текущую версию…») — гонка `start()` ↔ «Сохранить» больше не даёт 409; в Processing закрыт TD-55 (зомби Chromium съедали `pids_limit`: 1023/1024 после ~90 рендеров → `render_failed`/`timeout`; теперь 4 pid после 41 задачи).
- **6.5c-1 (2026-12-13, ветка `step/6.5c1-versions-download`, TD-59):** вьюер по умолчанию показывает **обработанный** GLB (`ModelDetailDto.modelUrl`; раньше грузился исходник — отсюда «чистая модель»), после сохранения ждёт `Ready` («Обрабатывается…»), селектор версий `?v=latest|original|N` с dispose и откатом (`POST .../restore`); ключи `processed/v{N}/model.glb` и `preview/v{N}/preview.webp`; `GET /api/models/{id}/versions`; `GET /api/models/{id}/download?version=&target=glb|original|png` с именем файла и единой проверкой права `canDownloadProcessed` (`IUserLimits`, по умолчанию true, флаг в `/api/config`, будущий премиум — TD-61); в библиотеке бейдж «Изменена · N верс.» и кнопки «Скачать модель»/«Версии». Вьюер/E2E: `paint.spec.ts` «versions: …» (покраска по умолчанию, «Исходная» чистая, скачанный GLB с цветом штриха).
- **6.5c-2 (2026-12-14, ветка `step/6.5c2-paint-ui`, TD-60 + TD-62 + TD-63):** режим рисования занимает область целиком — сцена на всю ширину, панель кисти **колонкой 280–320px справа** (сворачивается в рейл 72px), на ≤768px — **нижняя шторка** и компактная шапка; порядок блоков «инструмент → отмена/повтор → Сохранить → статусы → настройки → версии»; переключатель «Кисть/Камера» (жест рисования/вращения), курсор-кольцо по размеру кисти, версия фиксируется («Редактируется: версия N (последняя)», селектор отключён до выхода); все нативные контролы — из токенов `--field-*` с `color-scheme: dark` (баг «белый список на белом»), инвентаризация `npm run audit:controls`, контраст на экранах в `e2e/native-controls.spec.ts`; ретенция и удаление модели теперь снимают и объекты версий (`processed/v{N}`, `preview/v{N}`). Геометрия панели/сцены проверяется `e2e/paint-ui.spec.ts`; кадры `paint-*` — 1280×800, 768×1024, 390×844.
- **6.5c-3 (2026-12-14, ветка `step/6.5c3-multi-material`, ЧАСТИЧНО):** контракт стал мульти-материальным — `POST /api/models/{id}/textures` принимает `targets:[{materialIndex,width,height}]`, отвечает `uploads[]`; `TextureUpdated {targets:[{materialIndex,textureKey,width,height,sizeBytes}]}`; версия применяется атомарно; `ModelTexture.material_index` (уникальность `(model,version,material_index)`), объекты `textures/v{N}/m{idx}.png`; лимиты `MAX_PAINTED_MATERIALS=8`, `MAX_PAINT_VERSION_BYTES=64 МБ`. Processing меняет baseColor **ровно указанных** материалов, расщепляет общий `image` (копия для покрашенного), создаёт текстуру из `baseColorFactor` для материала без неё и не трогает `texCoord`/`KHR_texture_transform`. Детект UV: `uvOutOfRange`, `uvOverlapRatio`, флаги `uvTiled`/`uvOverlap` в `ModelProcessed` → колонки модели → `ModelDto`/`ModelDetailDto`, пересчёт `make reanalyze-models` (переопубликовка `ModelUploaded`, без загрузки файла). **Фронтенд (TD-65) готов:** холст на материал (индекс из `parser.associations`, без изменения формата GLB), штрих в материал из raycast, сохранение только изменённых целей одним `POST`, список материалов с «изменено: N», предупреждения о тайлинге/перекрытии (уровни `none/symmetric/strong` считает Processing), бюджет памяти на все холсты, UV→тексел с `texCoord`/`KHR_texture_transform`.
- **6.5c-3a/3b (2026-12-14):** тихий `make reanalyze-models` (`reprocess="analysis"`, без записи в S3 и смены статуса, `Gss Encryption Mode=Disable`, парсинг bool `1/true/yes/on`, защита покрашенного `processed/model.glb` при полном пересчёте); кисть по поверхности (**6.5c-3b**): экранное сэмплирование с `getCoalescedEvents`, рекурсивное дробление, разрыв на швах/промахах/смене материала, локальная плотность UV/3D, маска штриха (без переполнения opacity), ленивый BVH (`three-mesh-bvh@0.10.1`, MIT; `SkinnedMesh` идёт через штатный three.js raycast).
- **Открыто (срез 2+):** 6.5c-4 (временная развёртка и запекание) (TD-57 мульти-материал + TD-58а детект перекрытий UV), 6.5c-4 (временная развёртка и запекание); затем черновик в IndexedDB, `Pinned`, 4096², «залить класс».

## 3. Открытые задачи

### Фаза 3 (frontend)
- [x] **3c.7b-2 + 3c.7b-2a + 3c.7b-2b — слиты в `main`** (merge `5c11719`, 2026-12-08, человек подтвердил; §2/§2a/§2b)
- [ ] **3c.7b-3 — merge** (реализована и закоммичена: `step/3c7b3-upload-drawer`, `make verify-full` = PASS, §2c; ждёт подтверждения человека)

### Фаза 6 (RabbitMQ + Processing)
- [ ] **6.0 — merge** (контракты событий + брокер + права + готовность Gateway; `step/6.0-broker-contracts`, §2d; ждёт подтверждения человека)
- [ ] 6.1 (Outbox Models + консьюмеры + retry/DLQ + retry-эндпоинт + фейковый процессор + таймаут + флаг + SPA-polling/стадия «Обработка») — **только по команде человека**
- [ ] 6.2/6.3 (настоящий Processing: превью/GLB, лимиты и песочница, сжатая геометрия) — план сдаётся в конце 6.1
- [ ] 3c.7b-4 (P7: 3D-сцена в вьюере + адаптивный менеджер качества по Q2 + оптимизация `auth-object.glb` ≤ ~300 КБ) — **отложен до после Фазы 6; только по явной команде человека**
- [ ] 3c.7b-4 (P7: 3D-сцена в вьюере + адаптивный менеджер качества по Q2 + оптимизация `auth-object.glb` ≤ ~300 КБ) — **только по явной команде человека**
- [ ] Остальные экраны из инвентаря (Фаза 3)
- [ ] «Paint»-функционал → `frontend/src/features/...` (Фаза 3)

### Фаза 4 (auth)
- Все шаги завершены (4.0 … 4.3c.2b, слиты в `main`). Открыт только: durable rate-limit-счётчик — если Gateway уйдёт в несколько реплик (TD-25).

### Фазы 6–10
Не начаты — см. `IMPLEMENTATION_PLAN.md` (6: RabbitMQ + Processing; 6.5: Paint; 7: SignalR; 8: наблюдаемость; 9: AI; 10: CI/CD + вывод монолита).

### Открытый техдолг (детали — `docs/TECH_DEBT.md`)
- TD-6 (частично: refresh-токены есть в Auth; legacy-код удалён в 4.3c.1)
- TD-9 (`AppDbContext.cs` в `data/`), TD-12 (SHA-256 без растяжки — legacy `AccountService` удалён в 4.3c.1, Auth — PBKDF2; **статус в TD-файле не закрыт — проверить и закрыть при следующем касании auth**)
- TD-16 (конфиг живого демо вне репо), TD-17 (health/OpenAPI/CI — поэтапно), TD-18 (реальные превью — Фаза 6)
- TD-23 (финальная CSRF-модель), TD-25 (in-memory rate limit), TD-29 (Meshopt worker pool без dispose), TD-30 (мёртвый вес сборки ~1.2 МБ)
- TD-33 (сценарий отката БД — до первого прод-деплоя), TD-34 (квота/алерт на бакет — **предусловие первого прод-деплоя**), TD-35 (`Content-Type` не хранится в S3)
- TD-37 (мёртвый ключ `Upstream:Monolith` в `gateway/appsettings.json` — чистить вместе с ближайшим gateway-изменением)
- TD-40 (e2e-флейк `upload.spec.ts:97`, счётчик наблюдений: 1 — не чинить молча, не ослаблять ассерты), TD-41 (`JwksKeyProvider` продублирован в Models/Gateway — изменение = 2 файла + 2 регрессии), TD-42 (случайные логины в канонических кадрах библиотеки — пиксельный diff только в шапке)

## 4. Последние значимые действия (новые сверху)

1. **2026-12-09 — 6.0 (контракты + брокер + готовность)**: JSON Schema + примеры + C#-записи событий (`contracts/events`, `contracts/dotnet`); RabbitMQ в compose (dev — management UI только на loopback, prod — без портов), определения рендерятся one-shot из шаблона значениями из `infra/.env`, права `models`/`processing` — только свои очереди и обменники; `/health/ready` Gateway теперь требует полученный JWKS (латируется); ADR 0023. Закоммичен на `step/6.0-broker-contracts`; брокер проверен живьём; ждёт слияния человеком (§2d).
1. **2026-12-09 — 3c.7b-3 (P6, upload drawer)**: очередь переехала на уровень страницы (`UploadProvider`), панель стала drawer'ом (справа / bottom-sheet) с drop-zone, глобальным DnD-оверлеем и pipeline из 4 стадий; триггер «Загрузить» в сайдбаре/шапке со счётчиком; axe-фиксы (бейдж вне кнопки, контраст отменённой строки), `.app-shell { overflow: clip }`, мёртвый CSS убран, ссылка на вьюер без лишнего `/spa`; страж'и `upload-drawer.spec.ts` + overflow/axe; кадры `3c7b3-*` + раздел 15 compare; TD-42 закрыт, TD-43 зафиксирован; ADR 0022 «Поправка 3c.7b-3». Закоммичен на `step/3c7b3-upload-drawer`; `make verify-full` = PASS; ждёт слияния человеком (§2c).
1. **2026-12-08 — 3c.7b-2 + 3c.7b-2a + 3c.7b-2b слиты в `main`** (merge `5c11719`): человек принял каркас библиотеки (P4/P5) и оба auth-bugfix'а («багфикс принят, проблема решена»); пуш — за человеком. Стоп до 3c.7b-3 — только по явной команде.
2. **2026-12-08 — 3c.7b-2b (bugfix)**: шов на границе 60% — лампы переехали из `.auth-panel` на полновьюпортный слой `.auth-lamps` (обрезает только экран), тень карточки — auth-only `--auth-shadow-card` blur 70px (hover 78px; глобальный `--shadow-card` не тронут); страж `e2e/auth-seam.spec.ts`; кадры `3c7b2b-before-*` + перегенерация `3c6-*`/`3c7b2-*`/`3c7b2a-*`; раздел `#s-7b2b` в compare; ADR 0022 «Поправка 3c.7b-2b». Закоммичена на `step/3c7b2b-auth-seam-fix`, ждёт подтверждения человека (§2b).
3. **2026-12-05 — 3c.7b-2a (bugfix)**: auth viewport — лампы без отрицательных сдвигов, `.auth-page` ровно `100dvh` + `overflow: clip`, внутренний скролл карточки; страж `viewport-overflow.spec.ts` + классический скроллбар-проект; кадры `3c7b2a-*` + раздел `#s-7b2a` в compare; ADR 0022 «Поправка 3c.7b-2a»; TD-42. Закоммичена на `step/3c7b2a-auth-viewport-fix`, ждёт подтверждения человека (§2a).
4. **2026-12-03 — 3c.7b-2**: P4/P5 каркас библиотеки + legacy-токены — реализована на `step/3c7b2-library-shell`, закоммичена (7 коммитов, tip `d342cbf`), ждёт подтверждения человека (§2). Стоп до 3c.7b-3.
5. **2026-12-03 — 3c.7b-1 слита в `main`** (merge `de057f5`): P1 токены + P2/P3 вход/регистрация (одна страница, glass flip, БЕЗ 3D-сцены); ADR 0022 (поправки); `docs/design/ASSETS.md`, `FLIP_PROTOTYPE.md`.
6. **2026-12-02/03 — TD-39** (`00fdea1`): single-flight JWKS-fetch в Models и Gateway — ложные 401 на холодном JWKS-кэше под параллельной нагрузкой; регрессии `JwksConcurrentColdCacheTests` (оба сервиса). **TD-40** зафиксирован (отдельный UI-флейк `upload.spec.ts:97`). **`de4c007`** — канонические скриншоты пишет только `make screenshots`. **`676fa3a`** — лимиты e2e-стенда 1000/мин (паттерн TD-38).
7. **2026-12-02 — 3c.7a слита** (`f57e42e`): инвентаризация legacy-дизайна + план переноса P1–P8 (`docs/design/`); ответы человека Q1–Q5 (собственный `auth-object.glb`; 3D на ≤768px живое + адаптивный менеджер; только Inter; мёртвые элементы убрать; один flip-экран).
8. **2026-12-02 — 4.3c.1** (5 коммитов, `step/4-3c1-remove-auth-code`, слито): legacy-auth-код удалён из монолита (`AuthApiController`, `AccountService`, `PasswordService`, `JwtService`, HS256-ветка, `/api/me`, `JWT_*`-env); тег отката `pre-auth-cleanup`; `User`/`Person` заморожены.
9. **2026-12-02 — 4.3c.2a** (5 коммитов, `step/4-3c2a-data-prep`, слито): подготовка данных — read-only: бэкапы обеих БД с проверкой restore, инвентаризация сирот (24 строки / 48 объектов S3), `orphan-cleanup.py` (dry-run по умолчанию; инструмент и harness удалены как одноразовые в 5.5), drop-миграция `DropUsersAndPersons` **создана; применена в 4.3c.2b**, репетиция на копии (ADR 0018 §16).
10. **2026-12-01 — 4.3b** (слито, merge `1acbcdc`): Gateway маршрутизирует `/api/auth/**` + точный `/api/me` → Auth (order 0); refresh-лимит 30/мин (`RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE`); E2E: полный цикл/lockout/короткий токен (`make e2e-short`)/IDOR; rollback `pre-auth-switch` проверен живьём.
11. **2026-12-01 — 3c.6 слита** (`58e105e`): дизайн-система «тёмное стекло» (ADR 0022) — только внешний вид; токены `src/styles/tokens.css`, axe/a11y, 21 референсный скриншот.
12. **2026-11-30/01 — 5.5** (слито, merge `df5f9e1`): multipart-загрузка удалена (`/api/files*`, `UserFilesController`); API body-лимит — фиксированные 1 МБ (Gateway `ApiBodyLimitMiddleware` pre-check до YARP + Models); единственный путь загрузки — presigned; ADR 0021 §11 (TD-13/22/28/32 закрыты).
13. **2026-11-30 — TD-36** (`828c6b0`): Models Bearer при холодном JWKS-кэше (ложный 401) — `OnMessageReceived` читает Bearer явно; регрессия `JwksBearerColdCacheTests`. **TD-38** (`1a15336`): флейк e2e-https — лимиты стенда 1000/мин + `E2E_EXPECT_TIMEOUT_MS` (15 с для https-прогона).
14. **2026-11-29 — 5.0–5.4**: монолит → `services/models` .NET 10 (ADR 0019); сущность `Model` + статус-машина (ADR 0020, миграция `20261129005535_ModelsTargetEntity`); presigned-загрузка (ADR 0021, `MODELS_PENDING_EXPIRY_HOURS`); SPA на presigned; Gateway валидирует JWT по JWKS (TD-31 закрыт, ADR 0011 §7).
15. **2026-11-28 — 4.3c.2b**: применено `DropUsersAndPersons` (пин `MONOLITH_MIGRATE_TARGET`, бэкап #2, dry-run, apply 24 строки/48 объектов, live smoke, проверенный rollback; ADR 0018 §17). **Бэкапы `~/backups/3dpaint/20261128-161732` и `20261128-202108` хранить 30 дней (до ~2026-12-28), затем можно удалять.** Фаза 4 завершена.
16. **2026-11-27 — 4.3a / 4.3a.1**: монолит принимает RS256 от Auth (JWKS, троттлинг неизвестного `kid` 30 с, 401-не-500), owner — строка из `sub`; ключи Auth — GUID (`Guid.CreateVersion7()`).
17. **2026-11-26 — 4.0 / 4.1 / 4.2**: гигиена монолита; `services/auth` (Identity, JWT RS256 15 мин + JWKS, refresh-cookie `rt`); refresh-ротация (семейства, атомарный claim, grace 60 с, отзыв семейства), lockout 5/15 (тот же 401), SPA single-flight 401.
18. **2026-11-25 — 3d.2 / H / 3c.5 / 3d.0 / 3d.1**: Razor удалён — монолит API-only (ADR 0017, тег `pre-razor-removal`); Caddy TLS-контур (профиль `https`, `TLS_MODE=lan|prod`, ADR 0016, `make e2e-https`) + фиксы Gateway (`ClientKeyResolver` IPv4-mapped-канонизация, `SlidingWindowCounter` ms→ticks); локальные декодеры Draco/Meshopt/KTX2 (ADR 0014 §2); смоук-сьюит + `make check-prod`; корневой редирект `/` → `/spa/`.
19. **2026-11-24 — 3c.1 / 3c.1a / 3c.2 / 3c.3 / 3c.4**: экраны входа/регистрации + JSON auth API; rate limit 10/мин (in-memory); `GET/DELETE /api/models` + SPA-библиотека + `make e2e`; 3D-вьюер `/spa/models/:id`; временный экран загрузки + `MAX_UPLOAD_BYTES` (100 MiB) + GLB-валидация (ADR 0015).
20. **2026-11-23 — 3a / 3b.0**: каркас SPA (React 19 + Vite 7), маршруты Gateway, OpenAPI + `gen:api`; CSRF: Origin-проверка + JSON-only, OpenAPI dev-only (ADR 0011 §6).
21. **2026-11-22 — Фазы 0–2**: baseline (чек-лист 15 сценариев, TD-1–TD-15), монорепозиторий (`legacy/monolith`, `infra/`, `Makefile`), Gateway на YARP; 2.1 — .NET 10 (ADR 0012); 3.0 — публичный S3-эндпоинт (TD-3).

## 5. Ключевые рабочие факты

- **Запуск**: `make up` / `make down` / `make logs` / `make build` / `make test` (Models + Gateway) / `make test-auth`; полный список — `AGENTS.md` §6. `.env` — `infra/.env` (образец `infra/env/.env.example`).
- **E2E**: `make e2e` (станд `3dpaint-e2e`), `make e2e-short` (токены 5 с), `make e2e-https` (одноразовый Caddy-стенд `3dpaint-e2e-https`; CA — `E2E_CUSTOM_CA` → SPKI-список Chromium `--ignore-certificate-errors-spki-list`; лимиты стенда 1000/мин), `make check-prod` (production-стек), `make screenshots` (единственная команда, пишущая канонические `docs/screenshots/`).
- **.NET**: все сервисы — .NET 10 (LTS; корневой `global.json`; с 5.0 монолит на 10, ADR 0019).
- **Загрузка**: `POST /api/models` → запись `Pending` + presigned PUT (публичный эндпоинт, ключ `{ownerId}/{modelId}/original/{sanitizedFileName}`) → `POST /api/models/{id}/complete` (HEAD + первые 12 байт: GLB-проверка → `Uploaded` → **`Ready` (TEMP до Фазы 6)**). Cleanup `Pending` старше 6 ч по дефолту (`MODELS_PENDING_EXPIRY_HOURS`).
- **Лимиты**: `MAX_UPLOAD_BYTES` 100 MiB (app-level: create → 400, complete → 422 + удаление объекта); body API-запросов — 1 МБ (413 problem+json; Gateway — pre-check до YARP, иначе 502 у edge-прокси).
- **Auth**: JWT RS256, 15 мин, `iss`/`aud`/`exp` + `ClockSkew`; `kid` — JWK Thumbprint (RFC 7638); приём — cookie `jwt` (HttpOnly, Secure, Lax, `Path=/`) **или** `Authorization: Bearer` (в Gateway cookie приоритет; в Models — TD-36 фикс); refresh — opaque-токен в cookie `rt` (HttpOnly, Strict, `Path=/api/auth`), хэш в БД, ротация с grace 60 с; lockout 5 неудач / 15 мин — ответ тот же 401 «Неверный логин или пароль» (без 429, без enum); `GET /.well-known/jwks.json` — только в Auth (не вынесен на Gateway — решение 5.4).
- **JWKS-кэш** (Models и Gateway, копия кода — TD-41): ленивая загрузка, single-flight fetch (TD-39), сбой/таймаут 5 с → `FetchFailed` → 401 (не 500), троттлинг неизвестного `kid` — 1 fetch / 30 с.
- **Gateway rate limit** (in-memory, TD-25): `login`/`register` — 10/мин; `refresh` — 30/мин (`RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE`); ключ клиента — canonical IP (IPv4-mapped → IPv4, `KNOWN_PROXIES`/XFF-обход).
- **CSRF**: мутации `/api/**` — Origin-проверка (403) + `Content-Type: application/json` (415) + `SameSite=Lax/Strict`; финальная модель (antiforgery/double-submit) не принята (TD-23).
- **TLS (профиль `https`)**: Caddy, `TLS_MODE=lan|prod`; наружу — только порты Caddy на `BIND_ADDR`; LAN — без HSTS; наружный S3 — `E2E_S3_HTTPS_URL` (e2e).
- **S3**: бакет `userdata`; внутренний эндпоинт `storage:9000` (операции сервисов), публичный `PUBLIC_S3_ENDPOINT` (presigned-подпись, CORS `-s3.allowedOrigins`); ключи `{ownerId}/{modelId}/original/{name}`.
- **Миграции**: one-shot-контейнеры `auth-migrate` / `models-migrate` (web-процесс не мигрирует; AGENTS.md §5); пин `MODELS_MIGRATE_TARGET`.
- **Откат БД** — ручные `pg_dump`/`pg_restore` (проверен в 4.3c.2b) — TD-33: довести до сценария до первого прод-деплоя.

## 6. Известные проблемы и ограничения

- **TEMP (до Фазы 6):** `complete` → `Ready` без обработки; превью — SVG-заглушка (TD-18); RabbitMQ/Processing/AI отсутствуют; статусы Uploaded/Processing недостижимы публичным API (в e2e ставятся `setModelStatusDb` через psql на одноразовом стенде).
- **SeaweedFS 4.54**: presigned PUT без лимита размера (`content-length-range` не поддерживается — TD-34, **предусловие первого прод-деплоя**: квота/алерт на бакет); `Content-Type` при PUT не хранится (TD-35).
- **TD-41**: `JwksKeyProvider` продублирован в `services/models/Security/` и `services/gateway/Security/` — любое изменение вносить в оба сервиса + регрессии в оба test-проекта; дрифт недопустим.
- **TD-37**: мёртвый ключ `Upstream:Monolith` в `services/gateway/appsettings.json` — почистить вместе с ближайшим gateway-изменением.
- **TD-40**: UI-флейк `frontend/e2e/upload.spec.ts:97` (oversized-file, 1 наблюдение 2026-12-02 на e2e-https-стенде) — не чинить молча, не ослаблять ассерты; каждое новое наблюдение — новая строка в TD-файле.
- **Бэкапы 4.3c.2b**: `~/backups/3dpaint/20261128-161732`, `~/backups/3dpaint/20261128-202108` — хранить до ~2026-12-28.
- **Мерджи/пуши**: в `main` и на `origin` — делает человек; ветки шагов локальные (исключение — `origin/step/3c1-auth-screens`).
- **Репозиторий**: `IMPLEMENTATION_PLAN.md`, `AGENTS.md`, `ARCHITECTURE.md` — вне git (решение человека, TD-20); бэкап перед компактированием 2026-12-03 — `/home/kodt/3dpaint-doc-backup-20261203/`.

## 7. Последние результаты проверок

**2026-12-09 (6.0, §2d):** `make test` — Models 81 + Gateway **115** (0 failed); контракты — .NET-сборка без предупреждений + round-trip сериализации всех трёх записей; брокер — живая проверка (импорт definitions: 4 очереди, 5 bindings, политика; 3 пользователя; management API → 401 сервисному пользователю); `make check-prod` — PASS (включая «rabbitmq publishes no ports in the production profile»); `make verify-full` — PASS.

**2026-12-09 (3c.7b-3, §2c; `make verify-full` = PASS):** lint 0 / `tsc -b` ✓; vitest **169 passed** (17 файлов); `npm run build` ✓ (index JS 345.80 kB / gzip 107.98 kB; CSS 34.30 kB / gzip 7.59 kB; ViewerPage без изменений); `gen:api:check` ✓; `make test` — Models 81 + Gateway 111 (0 failed); `make test-auth` — 32; `make e2e` — **99 passed / 3 skipped**; `make e2e-https` — **101 passed / 1 skipped**; `make check-prod` — PASS; `make screenshots` — 12 passed / 1 skipped. Бандл к 3c.7b-2b: +2.3 kB gzip (≤15 kB).

**2026-12-08 (3c.7b-2b, §2b; слиянное дерево = `448ef97`, merge `5c11719`):** lint/tsc 0; vitest 159 passed; build ✓; `gen:api:check` ✓; `make test` — Models 81 + Gateway 111 (0 failed); `make e2e` — 89 passed / 3 skipped; `make e2e-https` — 91 passed / 1 skipped; `make check-prod` — PASS; `make screenshots` — 12 passed / 1 skipped.

**2026-12-03 (3c.7b-2, §2):** `make test` — Models 81 + Gateway 111 (0 failed); `make e2e` — 80/80; `make e2e-https` — 82/82; `make check-prod` — PASS; frontend — 159 vitest, lint/tsc/build ✓, axe 0 violations, blur-бюджет ≤ 2 ✓.

**2026-11-30 (5.5, merge `df5f9e1`):** `make test` — Models 78/78, Gateway 110/110 (+5 `ApiBodyLimitTests`); `make test-auth` — 32/32; `make e2e` — 43 passed, 2 skipped; `make e2e-short` — 1/1; `make e2e-https` — 45/45 (413 проходит и через Caddy); `make check-prod` — PASS; frontend 146 тестов; `gen:api` — схема пересобрана (−`/api/files*`).

**2026-11-29 (5.4, Gateway на JWKS):** `make test` — Models 78/78, Gateway 107/107 (+34 `JwtAuthTests`); `make e2e` — 41/41; `make e2e-short` — 1/1 (5-секундные токены, refresh через Gateway); `make e2e-https` — 43/43; live-смоук через dev-Gateway: 401 problem+json + `WWW-Authenticate: Bearer` на защищённых без токена; публичные `/api/config`, `/api/health`, login/register — без токена; мутация без Origin — 403 до аутентификации; cookie/Bearer (включая холодный JWKS-кэш) — 200; мусор-токен — 401.

## 8. Следующий шаг

0. **6.5c-2** ждёт слияния человеком (`step/6.5c2-paint-ui` → `main`). Дальше —
   только по команде: **6.5c-3** (TD-57 мульти-материальная покраска + TD-58а
   детект перекрытий/тайлинга UV), затем **6.5c-4** (временная развёртка и
   запекание).
1. **Слияние 6.0** человеком (`step/6.0-broker-contracts` → `main`; пуш — за человеком).
2. **6.1** (Outbox Models + консьюмеры + retry/DLQ + retry-эндпоинт + фейковый процессор + таймаут + `MODELS_FINALIZE_WITHOUT_PROCESSOR` + SPA-polling/стадия «Обработка») — **только по команде человека**.
3. **6.2/6.3** (настоящий Processing и рендер превью) — план сдаётся в конце 6.1.
