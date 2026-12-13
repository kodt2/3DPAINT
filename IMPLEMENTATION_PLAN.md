# IMPLEMENTATION_PLAN.md — план миграции на микросервисы

Читать вместе с `AGENTS.md` и `ARCHITECTURE.md`.

**Как пользоваться планом**
- Выполняй фазы **строго по порядку**. Внутри фазы — по шагам.
- Один шаг = одна ветка `step/<фаза>-<имя>` = один PR.
- После каждого шага система запускается и работает как раньше (плюс новое).
- По завершении шага отметь пункты `[x]`, обнови таблицу прогресса и приложи отчёт (формат в `AGENTS.md`, раздел 7).
- Пункты «Удаление старого кода» выполняются **только после подтверждения человека**.


> **История (с 2026-12-03):** подробные отчёты по завершённым шагам вынесены в
> `docs/history/` (индекс — `docs/history/README.md`); в этом файле остаются прогресс,
> описания шагов, открытые пункты и критерии готовности. Отчёты по новым завершённым шагам
> дописывать в соответствующий файл `docs/history/`.

## Прогресс

| Фаза | Название | Статус |
|---|---|---|
| 0 | Разведка и базовая линия | ✅ выполнена, подтверждена человеком (2026-11-22) |
| 1 | Монорепозиторий и инфраструктурный каркас | ✅ выполнена (2026-11-22), слияна человеком в `main` |
| 2 | Gateway перед монолитом | ✅ выполнена (2026-11-22), слияна человеком в `main` |
| 3 | Frontend выделен из монолита | 🔶 в работе — 3.0–3d.2, 3c.6, 3c.7a, 3c.7b-1 слиты в `main` (3c.7b-1 — merge `de057f5`, 2026-12-02); **3c.7b-2** (P4 каркас библиотеки sidebar/drawer + P5 карточка модели) закоммичена 2026-12-03 на `step/3c7b2-library-shell` (tip `d342cbf`); **3c.7b-2a** (bugfix: auth viewport — скроллбары без содержимого) закоммичена 2026-12-05 на `step/3c7b2a-auth-viewport-fix`; **3c.7b-2b** (bugfix: шов на границе 60% — лампы на слой `.auth-lamps`, тень auth-only 70px) закоммичена 2026-12-08 на `step/3c7b2b-auth-seam-fix`; **все три слиты в `main` (merge `5c11719`, 2026-12-08, человек принял)**; **3c.7b-3 (P6: upload drawer) реализована и закоммичена 2026-12-09 на `step/3c7b3-upload-drawer` (`make verify-full` = PASS) — ждёт слияния человеком**; 3c.7b-4 (P7) отложен до после Фазы 6. Детали: раздел «Фаза 3» ниже + `docs/history/phase-3-frontend.md` |
| 4 | Auth Service | ✅ **завершена** (2026-11-28; 4.3c.1/4.3c.2a — 2026-12-02) — 4.0–4.3c.2b всё слито в `main`. Открыт только: durable rate-limit-счётчик (TD-25). Бэкапы 4.3c.2b хранить до ~2026-12-28. Детали: раздел «Фаза 4» ниже + `docs/history/phase-4-auth.md` |
| 5 | Model Service + S3-хранилище | ✅ **завершена** (5.0–5.5, 2026-11-28…30; преобразование монолита на месте — ADR 0019; удаление multipart в 5.5 — ADR 0021 §11) |
| 6 | RabbitMQ + Processing Worker | ☐ |
| 6.5 | Модуль покраски (Paint) | 🔶 **срез 1 готов и проверен** (2026-12-13, `step/6.5a-paint-slice1`, ждёт мержа); TD-53/TD-52 закрыты; срез 2 — по ADR 0010 §14 |
| 7 | Уведомления о статусах в реальном времени | ☐ |
| 8 | Наблюдаемость и надёжность | ☐ |
| 9 | AI Service (контракт и заглушка) | ☐ |
| 10 | CI/CD и вывод монолита из эксплуатации | ☐ |

---

## Фаза 0. Разведка и базовая линия — ✅ выполнена, подтверждена человеком (2026-11-22)

**Цель:** понять, что есть, и зафиксировать, что «работает». Код не меняется.

- Артефакты: baseline-`docs/CURRENT_STATE.md` (все разделы + чек-лист ручной проверки на 15 сценариев),
  `docs/TECH_DEBT.md` (начальные TD-1–TD-15), ответы на «Открытые вопросы» `ARCHITECTURE.md` §12.
- `docker compose build`/`up` — успех (с оговоркой TD-14: образ `minio/minio` был недоступен —
  решено в шаге 1.0: SeaweedFS, ADR 0009); все 15 сценариев прогнаны.
- Отчёт: `docs/history/phase-0-1.md`.

**Готово, когда:** `docs/CURRENT_STATE.md` существует, чек-лист пройден на текущем коде, список вопросов к человеку подготовлен.

---

## Фаза 1. Монорепозиторий и инфраструктурный каркас — ✅ выполнена (2026-11-22), слияна в `main`

**Цель:** привести структуру репозитория к целевой, ничего не ломая.

- **1.0 «зелёная baseline»:** SeaweedFS `chrislusf/seaweedfs:4.54` (TD-14, ADR 0009), `MINIO_BUCKET=userdata` (TD-2),
  публикация порта `${WEB_PORT:-8080}:8080`, регион S3 из конфига (`MINIO_REGION`), `restart: unless-stopped` для web.
- **1.1:** монолит → `legacy/monolith/` (тег `pre-migration`, история сохранена), `infra/compose.yml` +
  `infra/compose.override.yml`, `global.json` (8.0; с 5.0 — 10.x), `.editorconfig`, `.gitattributes`,
  `docs/adr/` (ADR 0001–0010), `contracts/` (заглушка), `Makefile` (`up`, `down`, `logs`, `build`, `test`);
  рабочий `.env` — `infra/.env` (образец `infra/env/.env.example`; Compose v5 читает `.env` из каталога compose-файла).
- Отчёт: `docs/history/phase-0-1.md`.

**Готово, когда:** `make up` поднимает монолит с БД; сценарии из чек-листа проходят; история файлов сохранена (`git log --follow`).
**Откат:** `git revert` ветки / возврат на тег `pre-migration`.

---

## Фаза 2. Gateway перед монолитом — ✅ выполнена (2026-11-22), слияна в `main`

**Цель:** весь трафик идёт через YARP; монолит (с 5.0 — Models) обслуживает API.

- `services/gateway` (ASP.NET Core + YARP; c шага 2.1 — **.NET 10**, ADR 0012): catch-all-маршрут → upstream,
  `X-Correlation-Id` (генерация/проброс), Serilog, `/health/live` + `/health/ready`; публичный порт — только
  gateway `127.0.0.1:${WEB_PORT:-8080}:8080`; `MaxUploadBytes` (100 MiB) + `ActivityTimeout` 10 мин;
  6 интеграционных тестов (`make test`).
- TD-3 (presigned URL с внутренним hostname) в фазе не чинился — закрыт в шаге 3.0.
- Отчёт: `docs/history/phase-2-gateway.md`.

**Готово, когда:** все сценарии чек-листа проходят через `http://localhost:8080`; прямой доступ к монолиту снаружи закрыт.
**Откат:** вернуть публикацию порта монолита.

---

## Фаза 3. Frontend выделен из монолита — 🔶 в работе (детальный статус — таблица «Прогресс» выше)

**Цель:** UI живёт в `frontend/` как SPA на Vite + Three.js; монолит отдаёт JSON, а не Razor-страницы.

Эту фазу выполнять **по одной странице/экрану за PR**.

### Выполненные шаги

- [x] 3.0 (2026-11-22): публичный S3-эндпоинт (`PUBLIC_S3_ENDPOINT`): presigned-URL из публичного клиента, S3 на `127.0.0.1:${S3_PUBLIC_PORT}` + CORS — браузерные GET/PUT и превью работают (TD-3 закрыт).
- [x] 3a (2026-11-23): каркас SPA — React 19 + Vite 7 + TS strict (ADR 0011), Dockerfile (nginx), Gateway-маршруты `/api/*` → монолит, `/assets/*` + `/spa/*` → frontend (без `/legacy`-префикса), OpenAPI + генерация TS-клиента (`gen:api`), инвентарь экранов.
- [x] 3b.0 (2026-11-23): CSRF-защита мутаций `/api/**` — Origin-проверка в Gateway (403) + `Content-Type: application/json` (415); OpenAPI только в Development (ADR 0011 §6).
- [x] 3c.1 (2026-11-24): `/spa/login`, `/spa/register`, защищённый `/spa/library`-заглушка, JSON auth-эндпоинты + типизированный `/api/me`, TanStack Query, Playwright E2E через Gateway, dev-origin Vite.
- [x] 3c.1a (2026-11-24): rate limit `login`/`register` на Gateway (in-memory sliding window, 10/60 с, `KNOWN_PROXIES`/`KNOWN_NETWORKS`, ADR 0011 §6.2, TD-25); dev-контейнер Vite без root.
- [x] 3c.2 (2026-11-24): `make e2e` (изолированный стенд `3dpaint-e2e`); `GET/DELETE /api/models` (owner-check в SQL, чистые DTO, ADR 0013); SPA-библиотека: список, presigned-превью, пагинация, удаление с подтверждением.
- [x] 3c.3 (2026-11-24): 3D-вьюер `/spa/models/:id` (Three.js 0.187 + @react-three/fiber, ленивый чанк, доверенный `LoadingManager`, dispose GPU-ресурсов, ADR 0014).
- [x] 3c.4 (2026-11-24): временный экран загрузки (очередь, XHR-прогресс, drag&drop), единый лимит `MAX_UPLOAD_BYTES` (100 MiB), публичный `GET /api/config`, серверная GLB-валидация (ADR 0015).
- [x] 3c.5 (2026-11-25): сжатые GLB — локальные декодеры Draco/Meshopt/KTX2 (без CDN, `scripts/sync-decoders.mjs`, ADR 0014 §2); TD-26 закрыт.
- [x] H (2026-11-25): TLS-контур Caddy (профиль `https`, `TLS_MODE=lan|prod`, наружу — только порты Caddy, ADR 0016); `make e2e-https` (одноразовый стенд, CA в SPKI-список Chromium); фиксы дефектов Gateway (канонизация IPv4-mapped-адресов `ToCanonical`/`MapToIPv4` в `ClientKeyResolver` — иначе `KNOWN_PROXIES` молча не работал; часы `SlidingWindowCounter` ms→ticks).
- [x] 3d.0 (2026-11-25): смоук-сьюит «после зачистки» + `make check-prod` (`infra/check-prod-stack.sh`).
- [x] 3d.1 (2026-11-25): редирект `/` → `/spa/` (302, относительный `Location`), удаление `ApiCheck`, навигация без перезагрузки.
- [x] 3d.2 (2026-11-25): удаление Razor — монолит API-only (ADR 0017; 80 файлов; `MapControllers()`; тег `pre-razor-removal`; TD-1/TD-5/TD-15 закрыты).
- [x] 3c.6 (2026-11-30): дизайн-система «тёмное стекло» (ADR 0022) — только внешний вид; токены `src/styles/tokens.css`, axe/a11y (WCAG A+AA), 21 референсный скриншот `docs/screenshots/3c6-*`.
- [x] 3c.7a (2026-12-01, принята 2026-12-01): инвентаризация legacy-дизайна + план переноса P1–P8 (`docs/design/LEGACY_UI.md`, `DISCREPANCIES.md`, `PORT_PLAN.md`, `compare.html`); ответы человека Q1–Q5: `auth-object.glb` — собственный ассет (Q1), на ≤768px 3D-сцена живая + адаптивный менеджер качества (Q2), только Inter (Q3), мёртвые элементы убрать (Q4), один экран входа/регистрации с flip (Q5); 3c.7b разбит на 4 подшага.
- [x] 3c.7b-1 (2026-12-02, слита `de057f5`): P1 токены + P2/P3 вход/регистрация с flip, БЕЗ 3D-сцены; `docs/design/ASSETS.md`, `docs/design/FLIP_PROTOTYPE.md`; ADR 0022 (поправка).
- [x] 3c.7b-2 (2026-12-03, `step/3c7b2-library-shell`, закоммичена, tip `d342cbf`, слита в `main` merge `5c11719` 2026-12-08): P4 каркас библиотеки (sidebar/drawer) + P5 карточка модели; глобальные токены — legacy-значения (ADR 0022 «Поправка 3c.7b-2»). Человек принял.
- [x] 3c.7b-2a (2026-12-05, `step/3c7b2a-auth-viewport-fix`, от `d342cbf`, закоммичена, слита в `main` merge `5c11719` 2026-12-08): bugfix — на `/spa/login`/`/spa/register` скроллбары без содержимого при зуме 100% (decor-лампы с отрицательными сдвигами растягивали документ: 1330×900 при 1280×800): лампы — внутрь углов, `.auth-page` ровно `100vh`/`100dvh` + `overflow: clip`, внутренний скролл карточки только когда не помещается; страж `e2e/viewport-overflow.spec.ts` + Playwright-проект `chromium-classic-scrollbars` (`--hide-scrollbars` убран — headless-Chromium по умолчанию скроллбары прячет и баг был невидим); кадры `3c7b2a-*`, compare раздел 13, ADR 0022 «Поправка 3c.7b-2a», TD-42. Человек принял.
- [x] 3c.7b-2b (2026-12-08, `step/3c7b2b-auth-seam-fix`, от `5f9a3e5`, закоммичена, слита в `main` merge `5c11719` 2026-12-08): bugfix — вертикальный шов на границе 60% auth-экрана: после 3c.7b-2a `.auth-panel` обрывает всё, что в ней рисовалось, и лампы + тень карточки стояли в панели (A/B: baseline Δ71, лампы+тень off → Δ4): лампы переехали на полновьюпортный `aria-hidden`-слой `.auth-lamps` (позиции по брейкпоинтам сохранены), тень — auth-only `--auth-shadow-card` blur 70px (hover 78px; глобальный `--shadow-card` не тронут — карточки библиотеки); страж `e2e/auth-seam.spec.ts` (структурный: лампы на `.auth-lamps`, blur ≤70/78px; до — 2 failed, после — 2 passed); после фикса Δ20 (trade-off варианта (b), согласован человеком); кадры `3c7b2b-before-*` + перегенерация, compare раздел 14, ADR 0022 «Поправка 3c.7b-2b». Человек принял; **стоп по команде человека до 3c.7b-3**.
- [x] 3c.7b-3 (2026-12-09, `step/3c7b3-upload-drawer`, закоммичена, **не слита**): P6 — очередь на уровне страницы (`UploadProvider`/`useUpload`; закрытие drawer'а не прерывает загрузки, счётчик бейджем), drawer (desktop 420px / ≤768px bottom-sheet; focus-trap, возврат фокуса, `inert`), drop-zone + глобальный DnD-оверлей (`Files`-only), pipeline из 4 стадий (задел под «Обработка»), `progressbar`/aria-live-throttle/«Отменить»/«Повторить»/«Открыть»; гварды `upload-drawer.spec.ts` + overflow (+drawer/оверлей) + axe — нашли и исправлены: `.app-shell { overflow: clip }`, AA-контраст отменённой строки, бейдж вне кнопки (axe serious), лишний `/spa` в ссылке на вьюер; удалён мёртвый `.upload-item*` CSS; TD-42 закрыт, TD-43 (шум кадров); кадры `3c7b3-*` + раздел 15 compare; ADR 0022 «Поправка 3c.7b-3». NEXT: слияние человеком; 3c.7b-4 отложен до после Фазы 6.

### Не выполнено

- [ ] 3c.7b-3 (P6: upload drawer + pipeline) — **только по явной команде человека**.
- [ ] 3c.7b-4 (P7: 3D-сцена в вьюере + адаптивный менеджер качества по Q2 + оптимизация `auth-object.glb` ≤ ~300 КБ) — **только по явной команде человека**.
- [ ] Остальные экраны из инвентаря.
- [ ] Для «paint»-функционала (если он есть на клиенте) перенести логику в модули `frontend/src/features/...` без изменения поведения.

**Готово, когда:** весь UI работает из `frontend/`, смоук-сьюит «после зачистки» (см. `docs/CURRENT_STATE.md`) проходит (включая `make e2e-https` и `make check-prod`), `npm run lint && npm test && npm run build` зелёные, в git нет `node_modules` и чужих библиотек.

---

## Фаза 4. Auth Service — ✅ завершена (2026-11-28; 4.3c.1/4.3c.2a — 2026-12-02), всё слито в `main`

**Цель:** аутентификация вынесена в отдельный сервис, остальные проверяют JWT локально.

- [x] ADR 0007 (JWT RS256 + JWKS); дополнен ADR 0018 (ключи, ротация, kid=thumbprint, тестовая стратегия).
- [x] 4.0 (2026-11-26): гигиена/подготовка — whitelist `.glb` из конфига `ALLOWED_UPLOAD_EXTENSIONS` + единый источник для `/api/config`, мёртвый код TD-7/TD-10, строгий Gateway `/health/ready`, параллельные E2E/HTTPS-стенды.
- [x] 4.1 (2026-11-26): `services/auth` (.NET 10, ASP.NET Identity, свой PostgreSQL, миграции — только one-shot `auth-migrate`): `register`/`login`/`logout`/`me` + `/.well-known/jwks.json`; JWT RS256 15 мин; refresh — opaque-токен в cookie `rt` (хэш в БД); ключи: dev — named volume, prod — fail-fast (ADR 0018).
- [x] 4.2 (2026-11-26): refresh-ротация (семейства, атомарный claim, grace-окно 60 с, повторное использование → отзыв семейства), lockout 5/15 (ответ — тот же 401, ADR 0018 §9), SPA single-flight-обработчик 401 (один refresh на конкурентные 401), фоновая очистка refresh-токенов.
- [x] 4.3a (2026-11-27): монолит принимает RS256 от Auth (JWKS: ленивая загрузка, кэш, троттлинг неизвестного `kid` 30 с, сбой → 401 не 500) + owner — строка из `sub` (миграция `user_id` int→text); интеграционные тесты монолита (ADR 0018 §11).
- [x] 4.3a.1 (2026-11-27): ключи пользователей Auth — GUID (`Guid.CreateVersion7()`, `sub` — каноническая строка в нижнем регистре); начальная миграция пересоздана с нуля; фикс refresh-race (ADR 0018 §11).
- [x] 4.3b (2026-12-01): Gateway маршрутизирует `/api/auth/**` + точный `/api/me` в Auth (order 0); rate limit `refresh` — 30/мин (`RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE`); E2E: полный цикл, lockout, короткий токен (5 с, `make e2e-short`), IDOR; rollback `pre-auth-switch` проверен живьём (ADR 0011 §6.3, ADR 0018 §13).
- [x] 4.3c.1 (2026-12-02): из монолита удалён legacy-auth-код (`AuthApiController`, `AccountService`, `PasswordService`, `JwtService`, HS256-ветка, `/api/me`, `JWT_*`-env; тег `pre-auth-cleanup`); сущности `User`/`Person` заморожены (ADR 0018 §15 — удаление в 4.3c.2).
- [x] 4.3c.2a (2026-12-02): подготовка данных — read-only: бэкап обеих БД с проверкой restore, инвентаризация сирот (24 строки, 48 объектов S3), `orphan-cleanup.py` (dry-run по умолчанию, guard не-GUID, size guard), drop-миграция `DropUsersAndPersons` **создана, не применена**, репетиция на копии (ADR 0018 §16).
- [x] 4.3c.2b (2026-11-28, по явной команде): применение — пин `MONOLITH_MIGRATE_TARGET`, бэкап #2 с проверкой restore, dry-run-сверка, apply (24 строки/48 объектов), явное применение `DropUsersAndPersons`, live smoke, проверенный rollback (ADR 0018 §17). **Бэкапы `~/backups/3dpaint/20261128-161732` и `20261128-202108` хранить 30 дней (до ~2026-12-28).**
- ~~**Миграция пользователей**~~ — **отменено (2026-11-22)**: в проде нет пользователей, которых нужно сохранить; SHA-256-хэши монолита не мигрируются, Auth — сразу ASP.NET Identity (PBKDF2).

Открытый пункт фазы:

- [ ] Дurable rate-limit-счётчик (Redis или аналог) — если Gateway масштабируется в несколько реплик; сейчас in-memory (TD-25, ADR 0011 §6.2: N реплик = N× лимит).

**Готово, когда:** вход и регистрация идут через Auth; существующие пользователи входят со своими паролями (или по согласованной процедуре); монолит и Gateway не обращаются к Auth на каждый запрос. — выполнено: auth — только Auth Service; Models и Gateway валидируют JWT локально по JWKS.
**После подтверждения:** удалить из монолита auth-код — выполнено в 4.3c.1 (код, 2026-12-02) и 4.3c.2 (таблицы, 2026-11-28).

Отчёты: `docs/history/phase-4-auth.md`; фактическое состояние — `docs/CURRENT_STATE.md`.

---

## Фаза 5. Model Service + S3-хранилище — ✅ завершена (5.0 — 2026-11-28 … 5.5 — 2026-11-30)

**Цель:** метаданные моделей — в Models, файлы — в S3-хранилище, загрузка напрямую из браузера.

> **Примечание 2026-11-22 (шаг 3.0):** presigned URL уже подписываются с публичного S3-эндпоинта (`PUBLIC_S3_ENDPOINT`, TD-3 закрыт) — Models Service будет использовать тот же паттерн (внутренний endpoint для своих операций, публичный — для подписи). Отдельного пункта «публичный endpoint» в Фазе 5 больше нет.

> **Ревизия 2026-11-28 (после Фазы 4, решение человека):** монолит (`legacy/monolith`) фактически стал Model Service (чистый JSON API, S3, owner-check, миграции, JWT по JWKS). **НЕ писать новый сервис с нуля — преобразовать монолит на месте** (ADR 0019). Фаза 5 = 5.0–5.4; 5.2–5.4 — только по явной команде человека.

- [x] 5.0 (2026-11-28/29, `step/5-0-models-rename`, тег `pre-models-rename`): `git mv legacy/monolith` → `services/models`, `LoginAndReg` → `ThreePaint.Models`, .NET 8 → **.NET 10 (LTS)** (ADR 0019), `MONOLITH_*` → `MODELS_*` (пин `MODELS_MIGRATE_TARGET` сохранён), Gateway `Upstream:Monolith` → `Upstream:Models`; поведение не изменилось.
- [x] 5.1 (2026-11-29, `step/5-1-model-data`, ADR 0020): целевая сущность `Model` (ARCHITECTURE §4.2: Id, OwnerId — GUID-строка без FK, Name, Status Pending/Uploaded/Processing/Ready/Failed, OriginalObjectKey, GlbObjectKey?, PreviewObjectKey?, …) + статус-машина в одном месте (37 тестов, полная матрица 5×5, включая Failed → Uploaded); миграция `20261129005535_ModelsTargetEntity` — адаптация существующей таблицы с сохранением данных, `Down()` обратима; DTO: `status`, `hasUv`, `failureReason?`; индексы.
- [x] 5.2 (2026-11-29, `step/5-2-presigned-upload`, ADR 0021, по явной команде): presigned-загрузка — `POST /api/models` → запись `Pending` + presigned PUT (публичный endpoint, ключ `{ownerId}/{modelId}/original/{sanitizedFileName}`, квота Pending → 429); `POST /api/models/{id}/complete` → HEAD объекта + первые 12 байт (GLB-проверка, Range) → `Uploaded`; **TEMP до Фазы 6: финализация сразу в `Ready` без обработки**; фоновая очистка `Pending` старше 6 ч по дефолту (`MODELS_PENDING_EXPIRY_HOURS`).
- [x] 5.3 (2026-11-29, `step/5-3-spa-presigned`, ADR 0021 §10, по явной команде): SPA на presigned-загрузке (XHR PUT с прогрессом, abort, повтор; стадии; Pending-строка скрыта до complete); multipart-эндпоинт оставлен до 5.5.
- [x] 5.4 (2026-11-29, `step/5-4-gateway-jwt`, ADR 0011 §7 / ADR 0018 §18, по явной команде): Gateway валидирует JWT по JWKS (cookie `jwt` приоритет **или** `Authorization: Bearer`; ленивый кэш, троттлинг неизвестного `kid` 30 с, сбой JWKS → 401 не 500; клиентские `X-User-*` удаляются; TD-31 закрыт; `/.well-known/jwks.json` на Gateway **не** добавлен; `JwksKeyProvider` продублирован в Models/Gateway — TD-41).
- [x] 5.5 (2026-11-30, `step/5-5-remove-multipart`, ADR 0021 §11, по явной команде): **удаление multipart-загрузки** (`POST /api/files/upload`, `GET /api/files`, `UserFilesController`); единственный путь загрузки — presigned; API body-лимит — фиксированные 1 МБ в Gateway (`ApiBodyLimitMiddleware`, 413 problem+json, pre-check до YARP) и Models; `MAX_UPLOAD_BYTES` — app-level проверка `sizeBytes` на create (400) и фактического размера на complete (422); удалён одноразовый `orphan-cleanup.py` (TD-13/TD-22/TD-28/TD-32 закрыты).

**Готово, когда:** новые модели загружаются через presigned (PUT + complete), список/просмотр/удаление работают, Gateway проверяет JWT (5.4), монолита в репозитории нет, multipart удалён (5.5). — **все пункты выполнены** (монолит удалён в 4.3c.2b).

---

## Фаза 6. RabbitMQ + Processing Worker

**Цель:** после загрузки модель автоматически обрабатывается; появляются превью и GLB.

**6a. Контракты и брокер**
- [x] 6.0: `contracts/events/*.schema.json` (draft 2020-12, `additionalProperties:false`, общие поля §7.1)
      + примеры; C# records в `contracts/dotnet` (`ThreePaint.Contracts.Events`). pydantic-модели и тест
      соответствия схеме перенесены в 6.1 (вместе с `services/processing`).
- [x] 6.0: RabbitMQ в compose (management UI только dev + loopback; prod-профиль без портов — правило в `check-prod`),
      права `models`/`processing` (наименьшие), пароли из `infra/.env` (definitions рендерит one-shot `rabbitmq-defs`).
- [x] 6.0: ADR 0004 формализован; детали топологии/прав/retry/DLQ — **ADR 0023**. Плюс `/health/ready` Gateway
      теперь требует полученный JWKS (латируется) — +4 теста (Gateway 115).

**6.0 закоммичен 2026-12-09 на `step/6.0-broker-contracts` (не слит).** NEXT (6.1): MassTransit + EF Outbox в Models,

**6.1 ВЫПОЛНЕН 2026-12-09 на `step/6.1-outbox-consumers` (не слит, ждёт человека).** Сделано: MassTransit 8.5.12 (Apache-2.0) + EF Outbox, событие в одной транзакции со сменой статуса, консьюмеры с маркером `ProcessedEvents`, `POST /api/models/{id}/retry` (условный UPDATE ⇒ одна публикация; неретраибельные коды → 409), свип `processing_timeout`, удалённая модель без зацикливания, Processing worker (fake) с ручным ack/DLQ, конформанс схем↔C#↔pydantic + `MT-MessageType` (C# reflection ↔ pytest), SPA (polling, стадия «Обработка», бейдж/анимация, «Повторить», превью), e2e `processing.spec.ts`, ADR 0023 (поправка 6.1 (2)) + CURRENT_STATE/README/TECH_DEBT/history. Проверено: Models 99, Gateway 115, pytest 28, vitest 178, e2e 104/3 skipped, `make verify-full`. NEXT: слияние человеком; 6.2 (реальный рендер + замеры) и 6.3 (удаление TEMP-режима) — только по команде.
**NEXT (после 6.1):** слияние `step/6.1-outbox-consumers` человеком → 6.2 (реальный рендер + ИЗМЕРЕНИЕ характеристик модели: куб/Draco-Meshopt/текстуры/большая модель, лимиты и песочница, поддержка сжатой геометрии или явный код ошибки) и 6.3 (удаление TEMP-режима `MODELS_FINALIZE_WITHOUT_PROCESSOR`). Оба — только по команде человека. `make verify-full` на 6.1 — PASS (2026-12-09).
**6.2 ВЫПОЛНЕН 2026-12-09 на `step/6.2-processing-real` (не слит, ждёт человека).** Сделано: `ModelProcessed.hasUv` (опционально) и `contracts/events/failure-codes.json`; TD-47 (`ModelDto.failureCode` + скрытие «Повторить») и TD-46 (`/api/config` → `processingTimeoutSeconds`); `ip_range` для сетей стендов; реальный процессор: собственный парсер GLB (измеренно дешевле pygltflib/trimesh), WebP-превью 512×512 через headless Chromium + three.js 0.187 (SwiftShader, локальные Draco/Meshopt), песочница (RLIMIT_AS, дочерние процессы с SIGKILL по таймауту, `processing-net` internal, read-only rootfs, tmpfs, cap_drop, лимиты), метрики по этапам. ADR 0024 с таблицами замеров. Проверено: pytest 34, Models 100, Gateway 115, frontend 178, e2e 106/3 skipped, e2e-https 108/1 skipped, нагрузка 21 последовательно + 8 параллельно — все Ready, `make verify-full` PASS. NEXT: слияние человеком; 6.3 (удаление TEMP-режима `MODELS_FINALIZE_WITHOUT_PROCESSOR`) — только по команде.
**6.3 ВЫПОЛНЕН (частично проверен) 2026-12-09 на `step/6.3-finalize-processing`.** Сделано: ассеты three для рендера больше не в git (build-stage образа тянет их `npm ci` из `frontend/package-lock.json`, локально — `sync-three-assets.mjs`; рассинхрон версий ловит `make verify` + pytest); удалён TEMP-режим (`MODELS_FINALIZE_WITHOUT_PROCESSOR`, `ISynchronousFinalizer`, серверный SVG-превью) — стенд Models-тестов получил собственный брокер и тестовый процессор; согласованы коды `failure-codes.json` ↔ C# ↔ vitest; наблюдаемость (`/health/ready` Processing с broker/S3/версией/счётчиками, периодические `processing_metrics`, `make queues`, `make audit-storage`, клапан `PROCESSING_MAX_TASKS`); `docs/RUNBOOK.md`; `make acceptance`. **Проверено:** Python 35 тестов, сборка образа processing, guard версий, `make test-processing`. **НЕ проверено:** .NET-тесты (NuGet недоступен — TD-51).
**6.3 ЗАКРЫТ 2026-12-12:** `make warm-nuget` (новая команда), `make test-models` 100/100, `make test` (Models 100 + Gateway 115), `make test-auth` 32/32, `make acceptance` 7/7, нагрузка 60/60 + 7/7 при 10 параллельных (3 удалены во время обработки, сирот 0), `make verify-full` PASS. TD-51 закрыт; открыт TD-52 (разовый флейк e2e при работающем dev-стеке).
**NEXT:** A3 (положение сцены входа, ветка `step/3c7b4b-scene-layout`) → затем Paint (6.5) и сегментация — по порядку работ человека.
`ModelUploaded` транзакционно с `Pending→Uploaded`; консьюмеры `ModelProcessed`/`ModelProcessingFailed` (идемпотентно
по `eventId`); retry 3 + DLQ; `POST /api/models/{id}/retry`; каркас `services/processing` с фейковым процессором (E2E)
и таймаутом; `MODELS_FINALIZE_WITHOUT_PROCESSOR` (default false, удаляется в 6.3); SPA-polling + стадия «Обработка» +
бейдж/анимация + «Повторить»; тесты (Outbox-атомарность при остановленном брокере, удалённая модель → ack без
зацикливания, невалидное сообщение → DLQ, идемпотентный повтор); docs. Дальше — СТОП (6.2/6.3 по команде).

**6b. Models: публикация и приём**
- [x] Подключить MassTransit + EF Outbox в Models; `ModelUploaded` публикуется транзакционно вместе с переходом в `Uploaded`.
- [x] Консьюмеры `ModelProcessed` / `ModelProcessingFailed` → обновление статуса и полей (идемпотентно).
- [x] Настроить retry, DLQ.

**6c. Processing**
- [x] Создать `services/processing` (Python, `uv`, `ruff`, `pytest`, Dockerfile, непривилегированный пользователь).
- [ ] Потребитель `ModelUploaded`: скачать файл из S3 → валидация (формат по содержимому, лимиты размера и числа полигонов, таймаут) → конвертация в GLB → генерация превью (WebP) → загрузка результатов в S3 → `ModelProcessed`.
- [ ] Обработка ошибок: битый файл / превышен лимит / таймаут → `ModelProcessingFailed` с кодом причины; процесс не падает.
- [ ] Тесты: набор маленьких тестовых моделей (валидные, битые, слишком большие) в `services/processing/tests/data/`.
- [ ] Выяснить и зафиксировать, как делается офф-скрин рендер в контейнере (EGL/OSMesa/Blender headless); описать в README сервиса.

**6d. Интеграция**
- [ ] Frontend: показывать статус и превью в списке; просмотр GLB в Three.js.
- [ ] E2E-тест: загрузка → `Ready` → превью доступно.

**Готово, когда:** загрузка тестовой модели приводит к `Ready` с превью и GLB; битый файл приводит к `Failed` с понятной причиной; при остановке Processing события не теряются и обрабатываются после запуска.

---

## Фаза 6.5. Модуль покраски (Paint)

**Цель:** пользователь рисует прямо на 3D-модели в интерактивном предпросмотре; результат сохраняется как версионная текстура; Processing пересобирает GLB.

Проектирование: `ARCHITECTURE.md` §13, ADR 0010 (2026-11-22). Реализация — только после завершения Фазы 6.

- [x] Контракты: `contracts/events/texture-updated.schema.json` + C# record в `contracts/dotnet` + pydantic-модель в Python.
- [x] Models: сущность `ModelTexture` (миграция); эндпоинты `GET /api/models/{id}/textures`, `POST /api/models/{id}/textures` (presigned PUT), `POST /api/models/{id}/textures/{textureId}/complete`; публикация `TextureUpdated` через Outbox; авторизация — только владелец.
- [x] Processing: консьюмер `TextureUpdated` → пересобрать GLB с новой текстурой → сохранить новый ассет + обновлённое превью → `ModelProcessed`.
- [x] Processing: при обработке модели определить наличие UV (TEXCOORD в примитивах glTF) и передать флаг в `Model` (`hasUv`) (решение 2026-11-22, ADR 0010 п.5).
- [x] Models: поле `Model.hasUv` (миграция) — источник для отключения покраски на клиенте.
- [x] Frontend: `frontend/src/features/paint` — raycast → UV → canvas-текстура (кисть: цвет, размер; ластик; undo/redo), сохранение PNG с прогресс-баром.
- [x] Модели без UV (решение 2026-11-22, ADR 0010 п.5): кнопка покраски **отключена с пояснением**; авто-развёртка (`xatlas`) в v1 **не делается**.
- [x] Тесты: оригинал не перезаписывается, версии нарастают, чужая модель недоступна, полный цикл покраски → пересборка.
- [x] Обновить чек-лист в `docs/CURRENT_STATE.md` (сценарии покраски).
- [ ] Срез 2+ (ADR 0010 §14): черновик в IndexedDB, откат версий в UI, `Pinned`, 4096², «залить класс» (после сегментации).

**Готово, когда:** покраска модели в браузере и сохранение создают новую версию текстуры; после обработки превью показывает раскрашенную модель; оригинальный файл в S3 не изменён; у моделей без UV кнопка покраски отключена с пояснением.

---

## Фаза 7. Уведомления о статусах в реальном времени

- [ ] SignalR-хаб в Models (`/hubs/models`), авторизация по JWT; пользователь получает события только по своим моделям.
- [ ] Gateway проксирует WebSocket.
- [ ] Frontend: подписка, обновление списка без перезагрузки; fallback на polling.
- [ ] Если Models масштабируется на несколько инстансов, добавить backplane (Redis) — **только при реальной необходимости**, зафиксировать в ADR.

**Готово, когда:** смена статуса модели отображается в UI в течение секунды без обновления страницы.

---

## Фаза 8. Наблюдаемость и надёжность

- [ ] OpenTelemetry (traces, metrics, logs) во всех сервисах; trace context в заголовках сообщений RabbitMQ.
- [ ] Collector + UI (Seq/Jaeger/Grafana LGTM, выбор в ADR) в compose-профиле `observability`.
- [ ] Метрики: длина очередей, DLQ, время обработки модели, ошибки по кодам.
- [ ] Health-checks во всех контейнерах + `depends_on: condition: service_healthy`.
- [ ] Polly / `Microsoft.Extensions.Http.Resilience` для исходящих HTTP (Gateway → апстримы).
- [ ] Тайм-ауты и лимиты ресурсов контейнеров (`mem_limit`, `cpus`) для Processing.
- [ ] Задача очистки: `Pending`-модели старше 24 ч → удаление записи и объектов.
- [ ] Документ `docs/RUNBOOK.md`: как смотреть логи, разбирать DLQ, перезапускать обработку модели.

**Готово, когда:** по одному `correlationId` можно проследить запрос от браузера до Processing и обратно; DLQ видна в метриках.

---

## Фаза 9. AI Service (контракт и заглушка)

**Цель:** подготовить точку подключения ИИ, не дожидаясь реальной модели.

- [ ] Согласовать с человеком, какие `task` будет поддерживать AI на старте и формат `params`.
- [ ] Контракты `AiJobRequested`, `AiJobCompleted`, `AiJobFailed`.
- [ ] Models: сущность `AiJob`, эндпоинты `POST /api/models/{id}/ai-jobs`, `GET /api/ai-jobs/{id}`, публикация и приём событий.
- [ ] `services/ai`: воркер-заглушка (копирует вход в результат / ждёт N секунд), отдельная очередь, `/health`.
- [ ] Compose-профиль `ai`; GPU-настройки описаны, но опциональны (`deploy.resources.reservations.devices`).
- [ ] Frontend: кнопка запуска AI-задачи и отображение результата.
- [ ] Тесты: полный цикл с заглушкой; сбой воркера → `AiJobFailed`.

**Готово, когда:** AI-задача проходит `Queued → Running → Succeeded` на заглушке; замена заглушки реальной моделью не требует изменений в Models и контрактах.

---

## Фаза 10. CI/CD и вывод монолита из эксплуатации

- [ ] GitHub Actions: сборка и тесты по изменённым путям (`services/*`, `frontend`, `contracts`), линтеры, сборка образов, Trivy-сканирование, `dotnet list package --vulnerable`.
- [ ] Публикация образов в GHCR с тегами по коммиту.
- [ ] Dependabot/Renovate.
- [ ] Деплой-скрипт (`docker compose pull && up -d`), порядок: миграции → сервисы.
- [ ] Gitleaks в pre-commit и в CI.
- [ ] Проверить, что `legacy/monolith` больше не получает трафика (логи Gateway за N дней).
- [ ] **С подтверждения человека:** удалить `legacy/monolith` и связанные compose-сервисы и БД; финальное обновление `README.md`, `ARCHITECTURE.md`, `AGENTS.md`.

**Готово, когда:** любой PR автоматически проверяется; система разворачивается с нуля одной командой по `README.md`; монолита в репозитории нет.

---

## Приложение A. Шаблон отчёта по шагу

```
## Шаг: <фаза.номер — название>
### Сделано
- ...
### Проверено (команда → результат)
- `dotnet test` → 42 passed
- `docker compose up -d` → все контейнеры healthy
- Ручной чек-лист: сценарии 1–12 ✔, 13 ✘ (причина)
### Не сделано / отложено
- ...
### Риски и замечания
- ...
### Вопросы к человеку
- ...
```

## Приложение B. Порядок действий при проблемах
1. Сломалась старая функциональность → остановись, откатись к последнему рабочему коммиту, опиши причину в отчёте.
2. Неясно, как поступить с данными → не трогай данные, задай вопрос.
3. Шаг оказался слишком большим → раздели на подшаги прямо в этом файле и предложи человеку новую разбивку.

---

## Отчёты по шагам

Отчёты по завершённым шагам (формат — Приложение A) с 2026-12-03 ведутся в `docs/history/`:

| Файл | Шаги |
|---|---|
| `docs/history/phase-0-1.md` | Фазы 0, 1 |
| `docs/history/phase-2-gateway.md` | Фаза 2, шаг 2.1 |
| `docs/history/phase-3-frontend.md` | 3.0, 3a, 3b.0, 3c.1–3c.5, H, 3d.0–3d.1, 3c.7b-1, 3c.7b-2, 3c.7b-2a, 3c.7b-2b, 3c.7b-3 |
| `docs/history/phase-4-auth.md` | 4.0, 4.1, 4.2, 4.3 (4.3a/4.3a.1/4.3b/4.3c) + исходный чек-лист Фазы 4 |
| `docs/history/phase-5-models.md` | полный исходный план Фазы 5 (5.0–5.5 с деталями) |
| `docs/history/current-state-20261203-snapshot.md` | снимок `docs/CURRENT_STATE.md` до компактирования (пошаговое состояние кода) |

Новые отчёты по завершённым шагам дописывать в соответствующий файл `docs/history/`.

### 3c.7b-4 ВЫПОЛНЕН (2026-12-09, ветка `step/3c7b4-auth-scene`)

Живая 3D-сцена входа по PORT_PLAN P7 + проверки P8: ассет оптимизирован
(3648 KB → 209 KB, 512 WebP + Meshopt, `optimize:auth-object` + `--check` в
`make verify`), статичный кадр (`gen:auth-still`), ленивый чанк после первого
кадра формы, менеджер качества (FPS/батарея/save-data/reduced-motion/hidden,
DPR ≤2) + тумблер «Эффекты», порт света/камеры/стадий из legacy, e2e по пикселям
(проект `chromium-webgl`), скриншоты `3c7b4-*`, доки (PORT_PLAN, ADR 0022,
ASSETS.md, CURRENT_STATE, README, history).
**Проверено:** tsc, eslint, vitest 215, сборка, e2e 3c7b4 (5 passed/3 skipped),
guard ассета, скриншоты и до/после локально.
**НЕ проверено:** .NET-часть и полный стенд (NuGet недоступен, TD-51) —
`make test`/`make e2e`/axe/viewport-overflow и перегенерация остальных
канонических кадров ждут восстановления сети.
**NEXT:** после NuGet — `make warm-nuget`, `make test`, `make test-models`,
`make verify-full`, `make acceptance` + нагрузка 60+10 (отчёт по 6.3), затем при
подтверждении — слияние 6.3 и 3c7b4. Задача B (ADR 0010 Paint) и C (ADR 0025
сегментация) — отдельные ветки, описание без кода.


### Ответы человека по платформе сегментации, второй раунд (2026-12-09)

Внесены в ADR 0025 §18 (и ADR 0010 §18): железо 2×RTX 3060 + `vramMB`,
профили `seg`/`gpu`, обязательные CPU-алгоритмы, вьюер частей с «разъездом»
(`kind=mesh-parts`, GLB с узлом на класс), печать (поверхностные метки ≠
замкнутое тело; варианты — гипотезы; очерёдность: просмотр → пробный STL-экспорт
→ решение о manifold; в v1 экспорта нет), `SEGMENTATION_KEEP_RESULTS=1`,
веса (`:ro` + sha256 + MIT), отсутствие пользовательских алгоритмов и метрик
качества, `UserLimits` как точка расширения, отдельные учётки воркеров,
профиль `seg`.

### Порядок работ (ответ человека 2026-12-09)

1. Доступ к NuGet → шаг 6.3: `make warm-nuget`, `make test-models`/`test`,
   `make verify-full`, `make acceptance`, нагрузка 60+10, отчёт, слияние 6.3.
2. Полный `verify-full` для `step/3c7b4-auth-scene` (сцена входа) + слияние.
3. **3c.7b-4a (A2)** — доработки сцены и формы входа (освещение/окружение,
   композиция, мобильный тумблер «Эффекты», дата, ошибки полей, сила пароля,
   подпись кнопки) — выполняется сразу после слияния 3c.7b-4.
4. **Paint (Фаза 6.5)** по ADR 0010 (дополнение 2026-12-09).
5. **Сегментация (ADR 0025)**: сначала каркас (манифест-схема, каталог,
   `seg-example`, события, `SegmentationJob`, API, слой во вьюере), затем
   реальные алгоритмы.
6. Публичный деплой (с усилением изоляции по TD-49).

---

## NEXT — состояние на 2026-12-13 (читать первым)

### Ветка и коммит

- Ветка: **`step/6.5a-paint-slice1`** (от `main` = `a7d36de`).
- Вершина: см. `git log --oneline -1` (после `e773414` идут фиксы 6.5a:
  жизненный цикл полотна + экспорт, `baseVersion` в сессии, verify/e2e TD-52,
  нагрузочный прогон и кадры `paint-*`).
- **Срез 1 закрыт:** штрих → PNG → `TextureUpdated` → пересборка GLB → превью
  с покраской работает; TD-53 и TD-52 закрыты (2026-12-13).

### Что сделано в 6.5a (и проверено)

- **Models**: `ModelTexture` + миграция `20261212181058_ModelTextureVersions`
  (pin в `infra/compose.yml`), API версий (`GET/POST /api/models/{id}/textures`,
  `POST .../{version}/complete`, `GET .../{version}/download-url`), проверки
  `hasUv`/`Ready`/`baseVersion` (409 + `currentVersion`), лимиты (2048, 16 МБ),
  PNG-подпись + IHDR по Range, квоты, IDOR → 404; `complete()` одной
  транзакцией (Superseded → Applied, Outbox `TextureUpdated`, модель →
  `Processing`); ретенция; `IUserLimits`.
- **Контракт**: `contracts/events/texture-updated.schema.json` + пример + C#
  record + pydantic; `message-types.json`; тесты конформанса; обменник
  `TextureUpdated`, биндинг в `processing.inbox`, права.
- **Processing**: консьюмер `TextureUpdated` (stdlib-пересборка GLB: retarget
  существующего image, материал/sampler не меняются), превью тем же sandbox,
  `ModelProcessed`; коды `texture_target_missing`/`texture_invalid`/
  `texture_rebuild_failed`.
- **Frontend**: движок кисти (15 unit), `surface.ts` — одно полотно на сессию
  (создаётся в `start()`, переезжает только на новый GLB, `exportPng()`
  сбрасывает dirty-rect, `dispose()` не обнуляет canvas), сессия ведёт
  `baseVersion`; панель кисти, кнопка «Рисовать» (`Ready` + `hasUv`),
  Ctrl+Z/Ctrl+Shift+Z/Ctrl+Y, камера по правой/средней/Alt.
- **TD-53 (закрыт).** «Белый PNG» давали два дефекта вне связки «движок →
  canvas»: Processing *добавлял* новый baseColor image вместо замены
  (`73a3f06`), и e2e-тест ставил цвет кисти через `input.value`, который
  React-контролируемый input игнорирует (штрих сохранялся в цвете по
  умолчанию). Диагностика и замеры — в поправке 6.5a ADR 0010.
- **TD-52 (закрыт).** `verify-full` управляет стендами сам: `gen:api:check` —
  минимальный набор `models`+`auth` (если dev-стек не поднят) и гашение после;
  перед `e2e`/`e2e-https` dev-стек останавливается и восстанавливается; 
  `E2E_WORKERS` = 2. Тайминг-зависимые тесты сделаны детерминированными.
- **Проверки:** Models 114, Gateway 115, Auth 32, pytest 40, vitest 261,
  `tsc`/eslint/`gen:api:check`, e2e 130 passed / 7 skipped, e2e-https 132 passed / 5 skipped (включая
  `paint.spec.ts` 3/3 без `fixme`), `make verify-full` PASS три раза подряд, `make acceptance` 8/8
  (+сценарий «рисование и сохранение»), нагрузка 20/20 сохранений на 1024² и
  2048², кадры `docs/screenshots/paint-{panel,stroke,saved}.png`.

### Замеры 1024²/2048² (20 сохранений подряд, «тихий» хост)

| Размер | PNG, КиБ (мин/медиана/макс) | «Сохранить», мс | Пересборка, мс | Цикл, мс |
|---|---|---|---|---|
| 1024² | 43.8 / 64.2 / 83.3 | 1553 / 1636 / 7359 | 2050 / 2064 / 2570 | 3611 / 3717 / 9763 |
| 2048² | 133.5 / 179.3 / 213.3 | 1853 / 1938 / 7726 | 2075 / 2580 / 2590 | 3977 / 4517 / 10302 |

Воспроизведение: `E2E_PAINT_LOAD=1 E2E_PAINT_SIZE=1024|2048 npx playwright test
e2e/paint-load.spec.ts --project=chromium` на стенде `compose.e2e` отдельным
проектом (dev-стек остановлен). Отчёт — `.tmp/paint-load-<size>.json`.
TD-54: редкие выбросы шага «Сохранить» (~7.4–7.7 с) — не установлено.

### Открытые дефекты/долги

- **TD-54** (низкий): выбросы времени сохранения в нагрузочном прогоне.
- Срез 2+ (по ADR 0010 §14): черновик в IndexedDB, откат на сохранённые
  версии в UI, `Pinned`, 4096² с подтверждением, «залить класс» после
  сегментации.

### Правила работы (кратко, из AGENTS.md §11)

- Бюджет токенов: `grep`/`sed -n` вместо чтения файлов целиком; проверки —
  `make verify` / `make verify-full` (полный лог в `.tmp/`), не отдельные
  команды; длинный вывод — в файл + `tail`/`grep`.
- Субагенты — **только** read-only поиск, разбор логов >200 строк, черновики
  документов. Код и тесты пишет основная модель (5 из 6 прошлых попыток
  субагентов на коде ушли в таймаут).
- Коммитить: логическими блоками, явными путями (`git add <файлы>`, не
  `git add .`); сообщения — Conventional Commits на английском; документация —
  на русском. Секреты, `.env`, `bin/`, `obj/`, `node_modules`, дампы и
  пользовательские файлы — никогда.
- Артефакты прогонов — в `.tmp/` или `/tmp`; `git status` после прогонов
  чистый; историю не переписывать; push делает человек.
- Одно и то же падение дважды → стоп, лог + гипотеза в отчёт (так было
  сделано для TD-53/TD-52; оба закрыты 2026-12-13).
- Новое правило по итогам TD-52: **не гадать, а измерять**. Диагностика TD-53
  сначала опровергла гипотезу («движок → canvas» был исправен), и только
  инструментированный прогон показал настоящие две причины. Если падение
  плавающее — сначала лог/измерение, потом правка.

### Порядок дальше

1. ~~**Paint срез 1 до зелёного**: TD-53 → `fixme` → `paint.spec.ts` 3/3 →
   TD-52 → `verify-full` PASS → `acceptance` → нагрузка 20 сохранений +
   замеры 1024²/2048² → отчёт~~ — **сделано 2026-12-13**, ждёт мержа
   человеком. Осталось только слияние ветки `step/6.5a-paint-slice1`.
2. **Paint срез 2** (по ADR 0010 §14): «залить класс цветом» (после
   сегментации), откат на сохранённые версии в UI (`RestoredFromVersion`),
   `Pinned`, черновик в IndexedDB, 4096² с подтверждением.
3. **Сегментация** (ADR 0025): каркас — схема манифеста, каталог,
   `services/seg-example`, события `Segmentation*`, `SegmentationJob`, API,
   слой/разъезд во вьюере (`kind=mesh-parts`); затем реальный алгоритм,
   GPU-профиль (`GPU_VRAM_MB` + проверка при старте), постобработчик `parts`,
   пробный STL-экспорт (ZIP) для ручной проверки в слайсере.
4. **Публичный деплой**: сначала решение по изоляции рендера (TD-49:
   userns/seccomp, отдельный хост или gVisor), затем прод-профиль и `make check-prod`.

