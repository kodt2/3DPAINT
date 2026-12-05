# Фаза 4: Auth Service (4.0–4.3)

> Исторические отчёты по шагам, вынесенные из `IMPLEMENTATION_PLAN.md` (компактирование 2026-12-03).
> Архив: не обновляется. Актуальное состояние — `docs/CURRENT_STATE.md`, план и открытые задачи — `IMPLEMENTATION_PLAN.md`.

---

## Отчёт: Шаг 4.0 — Гигиена и подготовка к Фазе 4 (2026-11-26)

Ветка: `step/4-0-hygiene` (создана от `main` `a3b185e`, после слияния 3d.2). Задача: (1) whitelist загрузок — из конфигурации, единый источник для сервера и `/api/config`, дефолт `.glb`; (2) убрать подтверждённый мёртвый код (TD-7) и неиспользуемую `System.Reactive` (TD-10); (3) Gateway `/health/ready` — пробирует монолит `/api/health` и готов только при 200; (4) E2E/HTTPS-стенды поднимаются параллельно основному стеку (без `make down`); (5) API-only смоук.

### Сделано
- **Whitelist из конфигурации (единый источник).** `UploadOptions.AllowedExtensions` (дефолт `.glb`) + `ParseAllowedExtensions` в `Program.cs` (нормализация: точка/регистр/дубли). `FileStorageService` валидирует расширение против `uploadOptions.AllowedExtensions` (хардкод `{.stl,.obj,.step,.stp,.glb}` удалён); `ConfigApiController` отдаёт тот же список в `/api/config` (хардкод `SpaUploadExtensions = [".glb"]` удалён). Compose: `AllowedUploadExtensions=${ALLOWED_UPLOAD_EXTENSIONS:-.glb}`; `infra/env/.env.example` — документация. Сервер отклоняет чужое расширение `400` (`Поддерживаются только файлы: <список>.`) **до** GLB-заголовка и S3/БД.
- **Мёртвый код (TD-7, TD-10).** Удалены: поле `AccountService._fileStorageService` (unused, CS8618/CS0169), `AccountService.DeleteAccountAsync(FileUploadViewModel)`, `Models/ViewModels/FileUploadViewModel.cs`, `<PackageReference System.Reactive>` (6.0.1). Подтверждено поиском (ссылок нет) и сборкой. Предупреждения 7 → 5 (остальные — pre-existing CS8618 в `RegistrationViewModel`/`LoginViewModel`, CS0618 в `AccountService`).
- **Gateway `/health/ready` — строгий.** `UpstreamHealthCheck` пробирует `GET /api/health` (не корню) и готов только при `200`; 404/5xx → `503` (`Upstream /api/health returned <status>.`); недоступность → `503` (`Upstream is not reachable.`). URL: `GetLeftPart(UriPartial.Path).TrimEnd('/') + "/api/health"` (без двойного слеша — найден и исправлен дефект). `/health/live` не тронут. Тесты: `StubUpstream.SetStatus(path, status)` + `Health_ready_returns_503_when_api_health_returns_404`; Gateway-тесты 62/62.
- **Параллельные E2E/HTTPS-стенды.** `app-network` — `${APP_NETWORK_SUBNET}` (дефолт `172.28.0.0/16`), Caddy и `KNOWN_PROXIES` Gateway — `${APP_NETWORK_CADDY_IP}` (дефолт `172.28.0.10`). Makefile: `e2e` → `172.29.0.0/16`, `e2e-https` → `172.30.0.0/16` (Caddy `172.30.0.10`). Основной стек и любой E2E-стенд живут одновременно — `make down` больше не нужен (ранее: «Pool overlaps with other one on this address space»). `APP_NETWORK_CADDY_IP` задокументирован в `.env.example`.
- **E2E-тест** `e2e/viewer.spec.ts`: сценарий «non-GLB показывает уведомление» (недостижим после сужения whitelist) заменён на «server-side отказ `.stl` → 400».
- `docs/CURRENT_STATE.md` — раздел 14 (состояние 4.0), `docs/TECH_DEBT.md` — TD-7/TD-10 закрыты.

### Проверено (команда → результат)
- `make test` → сборка монолита (Docker SDK 8) **успешно**, 5 предупреждений (pre-existing); Gateway `dotnet test` (Docker SDK 10, из `services/gateway/tests`) **Passed! 62/62**.
- `make up` → 5 контейнеров up; `GET /health/live` → 200, `GET /health/ready` → 200 `Healthy`, `GET /api/health` → 200, `GET /api/config` → `{"maxUploadBytes":104857600,"allowedUploadExtensions":[".glb"]}`.
- Живой smoke (через Gateway, `Origin`): `POST /api/files/upload` `.stl`/`.step` → **400** `Поддерживаются только файлы: .glb.`; валидный `.glb` (сгенерирован `glbfactory.ts`) → **200** (id, previewUrl, thumbnailUrl).
- `make e2e` **при поднятом основном стеке** (5 контейнеров) → **31 passed + 2 skipped** (https-спеки), 0 failed, без pool overlap.
- `make e2e-https` **при поднятом основном стеке** → **33 passed**, 0 failed, без pool overlap (стенд на `172.30.0.0/16`, Caddy `172.30.0.10`).
- `make check-prod` → **RESULT: PASS** (production-профиль: только Caddy наружу, монолит без портов, origins чисты, TLS prod).
- Секрет-чек диффа: секреты/ключи/токены/строки подключения с кредой не найдены.

### Не сделано
- Auth Service (4.1) и refresh-ротация/блокировки (4.2) не начаты — это следующие шаги, не в рамах 4.0.
- Монолит не обновлён с .NET 8 на .NET 10 (это отдельная задача).

### Риски
- Сужение whitelist до `.glb` ломало старый E2E-сценарий «non-GLB-уведомление» — исправлен заменой на тест server-side отказа; уведомление вьюера по-прежнему покрыто unit-тестом `ViewerPage.test.tsx`.
- Если в проде появятся не-GLB модели (легаси), вьюер покажет «Просмотр 3D недоступен» + «Скачать» — поведение корректно, но такие модели нельзя будет загрузить заново (по дизайну 4.0).

### Решения (на подтверждение)
1. **Whitelist — единый источник** `UploadOptions.AllowedExtensions`: серверная валидация и `/api/config` читают один и тот же список из `ALLOWED_UPLOAD_EXTENSIONS` (дефолт `.glb`).
2. **Дефолт — только `.glb`** (сужение с исторического `{.stl,.obj,.step,.stp,.glb}`); расширение — через переменную окружения, не хардкод.
3. **`/health/ready` требует 200** от `GET /api/health` (404/5xx/недоступность → 503) — закрывает слепое пятно 3d.2, когда прогон корня `/` маскировал 404-поверхность.
4. **E2E/HTTPS-стенды на отдельных /16** (`172.29.0.0/16` / `172.30.0.0/16`) — параллельно основному стеку без `make down`; дефолты основного стека не меняются (`172.28.0.0/16`, Caddy `172.28.0.10`).

### Вопросы к человеку
- Подтвердить решения 1–4 и слить `step/4-0-hygiene` (пуш — человек).
- Дальше: **4.1** (Auth Service в `services/auth`, .NET 10, ADR 0018) — **только по явной команде**. Не начинаю сам.

---


---

## Отчёт: Шаг 4.1 — Auth Service (2026-11-26)

Ветка: `step/4-1-auth-service` (создана от `main` `5dbb979`, после слияния 4.0). Задача: отдельный Auth Service в `services/auth` (.NET 10, ASP.NET Identity, свой PostgreSQL, JWT RS256 + JWKS, refresh-cookie), контракты совместимы с монолитом, Gateway-маршрут и refresh-ротация — 4.2.

### Сделано
- **`services/auth`** (новый сервис, .NET 10, ADR 0012): ASP.NET Core Web API + ASP.NET Identity (PBKDF2, стандартный хэшер), EF Core + Npgsql, Serilog, Swashbuckle OpenAPI. `TreatWarningsAsErrors`.
- **Эндпоинты** (контракты = монолит, только `id` добавлен в `AuthUserDto`):
  - `POST /api/auth/register` → 201/400/409; политика пароля: минимум 10 символов + встроенный список из 100 распространённых (`Security/CommonPasswords.cs`), отказ — 400 `ValidationProblemDetails` по полю `Password`.
  - `POST /api/auth/login` → 200/400/401; неверный логин/пароль — **один и тот же 401** `detail: "Неверный логин или пароль"` (без user-enum); cookie `jwt` (access, RS256, 15 мин) + `rt` (opaque refresh, httpOnly, `Path=/api/auth`).
  - `POST /api/auth/logout` → 204 (стирает обе cookie, идемпотентен).
  - `GET /api/me` → 200/401 (user id из `sub`/`NameIdentifier`; реализован **`/api/me`**, не `/api/auth/me` — совместимость с монолитом и SPA, расхождение с таблицей ARCHITECTURE §7.2 зафиксировано в ADR 0018 §5).
  - `GET /.well-known/jwks.json` → JWKS (RSA, `use: sig`, `alg: RS256`, `kid` = JWK Thumbprint RFC 7638; current + previous ключи).
  - `/health/live`, `/health/ready` (ready — с проверкой БД).
- **Ключи RS256 (ADR 0018 §1):** PEM PKCS#8 2048; `Jwt:CurrentKeyFile` + опциональный `Jwt:PreviousKeyFile`. **Production: fail-fast до старта HTTP при отсутствии current-ключа** (проверено). **Development: генерация if-missing**; one-shot `auth-keygen` (`command: ["keygen"]`) создаёт оба ключа в named volume `auth-keys` (0600). Ротация: current+previous в JWKS, валидация любым, подпись только current.
- **Identity токена — отдельная:** `AUTH_JWT_ISSUER`/`AUTH_JWT_AUDIENCE` (дефолты `3dpaint.auth`/`3dpaint`), независимы от монолитных `JWT_ISSUER`/`JWT_AUDIENCE` (задокументировано в `.env.example`).
- **Refresh-токены (часть 4.1):** opaque (32 байта, base64url), **в БД только SHA-256 хэш** (`RefreshTokens` — в миграции 4.1), срок из конфига; выдаётся cookie `rt` на логине. `POST /api/auth/refresh`, ротация, детект повторного использования, lockout, cleanup — **4.2**.
- **Компоновка:** `auth-db` (свой PostgreSQL, свой пользователь, пароль — `AUTH_DB_PASSWORD` из env, в git только example), one-shot `auth-initdb` (пользователь/БД) + `auth-migrate` (миграции + seed роли `User`), сервис **не** мигрирует при старте. Auth **без опубликованных портов** в main/dev/prod (проверка в `check-prod-stack.sh` §2b); исключение — e2e-стенд (прямой порт `E2E_AUTH_PORT`, дефолт 18095).
- **Тестовая стратегия (ADR 0018 §4): compose-стенд без Testcontainers.** `infra/compose.auth-test.yml` — одноразовый PostgreSQL (`auth-test-db`) + `dotnet/sdk:10.0` на частной сети `172.31.0.0/16` (не пересекается с 28/29/30). `make test-auth`: build → `migrate` → `keygen` (оба ключа) → `dotnet test` → **всегда** `down -v` (без контейнеров/сетей/volumes). Обоснование (docker-in-docker не нужен, реальный PostgreSQL, изоляция стенда) — в ADR.
- **Тесты** (`services/auth/tests`, 15 интеграционных, xUnit + WebApplicationFactory + TestServer): register (201/400 короткое/400 common/409 дубликат), login (200 + обе cookie, 401 неверный пароль, 401 неизвестный логин — одинаковый shape), me (200 с токеном, 401 без, 401 с поддельной подписью — `TamperSignature`), logout (204 + cookie удалены, me после → 401), JWKS (оба ключа, корректный thumbprint-kid), JWT-валидация (подмена payload → 401).
- **Найдено и исправлено (.NET 10, ADR 0018 §6):** `AddIdentity` ставит `DefaultAuthenticateScheme = "Identity.Application"` → стандартный auth-middleware аутентифицировал cookie-схемой, а не `Bearer` (валидный JWT → 401). Фикс: явные `DefaultScheme`/`DefaultAuthenticateScheme`/`DefaultChallengeScheme` = `Bearer` после `AddIdentity`. Регрессию держит тест `Me_WithValidToken_Returns200`.
- **Документы:** ADR 0018 (ключи, ротация, тестовая стратегия, .NET 10-нюанс, пастка base64url, совместимость контрактов), `infra/env/.env.example` (`AUTH_DB_PASSWORD`, `AUTH_JWT_*`, `AUTH_JWT_EXPIRY_MINUTES`), `check-prod-stack.sh` §2b, AGENTS.md §6 (`make test-auth`), `docs/CURRENT_STATE.md` (§15).

### Проверено (команда → результат)
- `make test-auth` (Docker SDK 10) → **Passed! 15/15** (Failed: 0, Skipped: 0); стенд разобран без остатков.
- `dotnet build` (Release, Docker SDK 10) → **0 ошибок, 0 предупреждений**.
- `make up` (основной стек) → auth-цепочка: `auth-initdb`/`auth-keygen`/`auth-migrate` exited 0, `auth-db` healthy, `auth` Up; `GET /health/live` 200, `/health/ready` 200; порты наружу — нет (проверено `docker compose ps`).
- Живой smoke (внутренняя сеть, curl): register 201 → login 200 (`Set-Cookie: jwt` + `rt`) → неверный пароль 401 `"Неверный логин или пароль"` → `/api/me` c cookie 200 → JWKS 200 (RSA, kid) → logout 204 → `/api/me` после logout 401.
- OpenAPI: `GET /swagger/v1/swagger.json` → 200; пути `/api/auth/{login,register,logout}`, `/api/me`; схемы `AuthUserDto`, `LoginRequest`, `RegisterRequest`, `ProblemDetails`, `ValidationProblemDetails`.
- **Совместимость `gen:api`:** `npx openapi-typescript` на swagger монолита и Auth — коды ответов всех 4 путей идентичны; `AuthUserDto` +`id` (разрешено), `RegisterRequest.fullName/birthDate` в Auth optional (монолит — required; совместимо: SPA шлёт оба поля всегда, клиентский input-тип задан вручную). Фронтенд-код без изменений компилируется.
- Production fail-fast: `docker run … ASPNETCORE_ENVIRONMENT=Production` с пустым `/keys` → контейнер падает **до** старта HTTP с `The current RSA signing key file '/keys/current.pem' does not exist`.
- `make check-prod` → **RESULT: PASS** (включая новое: «auth (step 4.1) publishes no ports in the production profile»).
- `make e2e` (при поднятом основном стеке) → **31 passed + 2 skipped** (https-спеки), 0 failed; стенд разобран без остатков.
- `make e2e-https` → **33 passed**, 0 failed.
- Секрет-скан диффа: PEM-блоки/ключи/секреты/строки подключения с кредой не найдены (в `.env.example` только `SECURE_*`-плейсхолдеры; в одноразовом test-стенде — фиксированный dev-пароль одноразового контейнера, задокументировано в шапке файла).

### Не сделано / отложено
- `POST /api/auth/refresh` (ротация, детект повторного использования, family-отзыв), lockout после N неудачных входов, отзыв refresh при logout, фоновая очистка просроченных — **4.2** (схема `RefreshTokens` и cookie `rt` на месте).
- Маршрут Gateway `/api/auth/**` → Auth, проверка JWT Gateway-ом по JWKS, rate limiting на login/register на стороне Auth — **4.2**.
- Монолит: проверка JWT по JWKS, удаление Identity из монолита — **4.3+** (после перевода трафика и подтверждения человека).
- Frontend-изменений не требуется (контракты совместимы).

### Риски и замечания
- `DefaultAuthenticateScheme` Identity — скрытое поведение .NET 10; при обновлении SDK тесты `AuthApiTests` это поймают (ADR 0018 §6).
- Окно ротации JWT = 15 мин: будущие валидаторы (Gateway 4.2) должны кешировать JWKS, а не ходить на каждый запрос (ADR 0007, ADR 0018).
- До 4.2 cookie `rt` не используется SPA (access-токен живёт 15 мин, далее перелогин) — намерено, чтобы не делать `/refresh` без ротации (ADR 0018 §5/альтернатива 5).
- Таблица `ARCHITECTURE.md` §7.2 (`GET /api/auth/me`) расходится с реальностью (`/api/me`) — поправить при следующей правке доков.

### Решения (на подтверждение)
1. **Ключи RS256: dev — генерация в named volume, prod — fail-fast; ротация current+previous; kid = JWK Thumbprint** (ADR 0018 §1).
2. **Тесты Auth — compose-стенд (без Testcontainers)** (ADR 0018 §4).
3. **Refresh: схема + cookie в 4.1, endpoint/ротация/lockout — 4.2** (ADR 0018 §2).
4. **`/api/me` (не `/api/auth/me`)** — совместимость с монолитом/SPA (ADR 0018 §5).
5. **Auth без внешних портов; прямой порт — только e2e-стенд; Gateway-маршрут — 4.2.**

### Вопросы к человеку
- Подтвердить решения 1–5 и слить `step/4-1-auth-service` (пуш — человек).
- Дальше: **4.2** (refresh-ротация/lockout/route Gateway) — только по явной команде. Не начинаю сам.

---


---

## План: Шаг 4.2 — Refresh-ротация, lockout, SPA-обработчик 401 (2026-11-26)

Ветка: `step/4-2-refresh-lockout` (от `step/4-1-auth-service` — 4.1 ещё не слит в main; после слияния 4.1 ветка 4.2 будет его продолжением).

### Коммит 1 — правки 4.1
1. `RegisterRequest`: `fullName` и `birthDate` — обязательные; валидация и сообщения 1:1 с монолитом (`[Required][StringLength(100)]`, `[Required] DateOnly` + кастомный атрибут: дата в прошлом, не раньше 1900-01-01; «The FullName field is required.», «The BirthDate field is required.» — точные тексты DataAnnotations).
2. Cookie-опции в одном месте (`Security/AuthCookies.cs`): `jwt` — HttpOnly, Secure, SameSite=Lax, Path=/; `rt` — HttpOnly, Secure, SameSite=Strict, Path=/api/auth. Тест атрибутов Set-Cookie.
3. `gen:api`: входные типы клиента не меняются (схема генерируется из монолита — он не трогается; проверить diff).

### Коммит 2 — Auth: refresh + lockout + cleanup
1. `POST /api/auth/refresh`: по cookie `rt` → ротация пары (новый access + новый refresh в той же семье). Старый токен помечается атомарно (`UPDATE ... WHERE ReplacedAt IS NULL`, проверка affected rows) → при параллельных запросах с одним токеном успешен ровно один.
2. Повторное использование уже заменённого токена:
   - в пределах grace-окна (60 c, защита от двойного fire браузера) → 401 без отзыва (дубликат);
   - вне окна → **отзыв всего семейства** + 401 + warning-лог (без токена в логах).
3. Expired/revoked/неизвестный токен → 401 (одинаковый ProblemDetails «Сессия истекла. Войдите снова.»).
4. Lockout (ASP.NET Identity): 5 неудач / 15 мин. Ответ — **401 с тем же телом** («Неверный логин или пароль»), без 429 (критерий: тело не отличает «заблокирован» от «неверный пароль»; асимметрия времени ответа — residual, в ADR).
5. `logout` → отзыв семейства refresh-токенов.
6. Фоновая очистка просроченных/отозванных refresh-токенов: каждый час, батчами (500), тест.
7. Миграция: `RefreshTokens.ReplacedAt` + индекс по `FamilyId`.
8. Настройки в `appsettings.json` (Lockout.*, RefreshToken.ReuseGracePeriodSeconds/Cleanup*); новых env-переменных нет.

### Коммит 3 — SPA: single-flight обработчик 401
1. `customFetch` в клиенте openapi-fetch: 401 → один общий `POST /api/auth/refresh` на всех конкурентных 401 → один retry исходного запроса; любой сбой refresh → один редирект на `/spa/login`; `/api/auth/*` вне обработчика; зацикливание исключено (excluded-пути + latch редиректа + guard на login/register экранах).
2. Пока Gateway шлёт `/api/auth/refresh` в монолит (404) — поведение = как сейчас: 401 → login, без петель.
3. Vitest: 10 конкурентных 401 → один refresh; сбой refresh → один редирект; не-401 → без refresh; `/api/auth/login` и `/api/auth/refresh` не проходят через обработчик.
4. E2E: сессия без refresh (выгнан access-cookie, rt отсутствует) → редирект на login, без петель.

### Коммит 4 — доки
ADR 0018 (refresh-модель/lockout/keys/ограничения), CURRENT_STATE, план.

### Проверка
`make test-auth`, `npm run lint/test/build`, `make e2e`, `make e2e-https`, `make check-prod`, smoke Auth (register/login/refresh/lockout/logout), diff `gen:api`, скан секретов.

### Вне рамок (4.3)
Маршруты Gateway `/api/auth/**` → Auth, JWT-валидация в Gateway/монолите по JWKS, удаление auth-кода и Identity из монолита, миграция БД монолита.

### Итог 4.2 (2026-11-26) — ВЫПОЛНЕНО

| Коммит | Что | Статус |
|---|---|---|
| `4a3da84` | Правки 4.1: обязательные `fullName`/`birthDate` (1:1 с монолитом, `[BirthDateRange]`), `AuthCookies` (jwt: Lax/Path=/; rt: Strict/Path=/api/auth), тесты Set-Cookie, `gen:api`-схема идентична монолиту | [x] |
| `e1db6da` | `POST /api/auth/refresh` (ротация семейства, атомарный claim, дубликат vs кража, единый 401), Identity lockout 5/15 (тот же 401), logout-ревок семейства, `RefreshTokenCleanupWorker` (час, батчи), миграция `ReplacedAt` + `IX_RefreshTokens_FamilyId`, 8 новых тестов | [x] |
| `6319385` | SPA single-flight 401 (`session.ts` + опция `fetch` openapi-fetch 0.17): один refresh на конкурентные 401, один retry из clone, latch-редирект (guard login/register), `/api/auth/**` вне; 5 Vitest + E2E `session.spec.ts` | [x] |
| доки | ADR 0018 §8–10 (refresh-модель, lockout-решение + DoS-риск, ограничения, SPA-обработчик), CURRENT_STATE §15.3/16 | [x] |

Проверка: `make test-auth` 29/29; frontend lint + 127 unit + build; `make e2e` 32 passed + 2 skipped; `make e2e-https` 34 passed; `make check-prod` (см. отчёт); diff `gen:api` — схема не изменилась; скан секретов — чисто.


---

## План: Шаг 4.3 — Перевод auth на Auth Service (2026-11-27, подтверждён человеком с изменениями)

Изменения к исходному плану (решения человека, 2026-11-27):
1. **Миграции пользователей монолит → Auth нет** (в проде пользователей нет; локальные dev-аккаунты можно потерять). Совместимость хэшей не полагается: монолит — собственная схема `SHA-256(password + соль)` без растяжки, без ASP.NET Identity (CURRENT_STATE §4); Auth — ASP.NET Identity (PBKDF2-HMAC-SHA512, 100 000 итераций, 16-байтовая соль — ADR 0018 §12); пароли не переносятся.
2. **Gateway JWT не проверяет** — проверку делает монолит. Перенос проверки на Gateway — Фаза 5 с Model Service; в TECH_DEBT + ADR 0018.
3. **`/.well-known/jwks.json` в Gateway не добавляется** — монолит ходит в Auth напрямую по внутренней сети.

### 4.3a — Монолит принимает RS256 от Auth + owner из `sub` (ветка `step/4-3a-monolith-jwks`)

Поведение для пользователей не меняется: Gateway всё ещё шлёт всё в монолит, логин/регистрация — монолит.

1. Монолит принимает два типа токенов: старый HS256 (как есть) и RS256 от Auth (JWKS, `AUTH_JWKS_URL`, issuer/audience из конфига Auth). Два `JwtBearer`-схема, выбор по `alg` JOSE-заголовка. Валидация не ослабляется: подпись, issuer, audience, срок — обязательны для обоих типов (для HS256 `issuer`/`audience` — из уже существующих `JWT_ISSUER`/`JWT_AUDIENCE`, которые сейчас не используются; токен HS256 пополнится этими claims).
2. JWKS: ленивая загрузка (не при старте), кэш в памяти; монолит стартует и отвечает `/api/health` при недоступном Auth; JWKS недоступен → защищённые эндпоинты 401 (не 500) + warning-лог; неизвестный `kid` → повторный запрос JWKS не чаще раза в 30 c; `RequireHttps` — конфиг (по умолчанию false, только для внутреннего адреса Auth), без хардкода.
3. `ClockSkew`: 30 c по умолчанию, настраивается (`JWT_CLOCK_SKEW_SECONDS`); в тестовом стенде 0. Применяется к обеим схемам.
4. Владелец файла: миграция монолита меняет `user_files.user_id` с `int` на `text` (данные сохраняются: `5` → `'5'`), внешний ключ на `users` снимается. Код берёт владельца из `sub` как строку (RS256; `MapInboundClaims=false`, явное чтение — проверить тестом); для HS256 — прежний lookup по login. Owner-check в SQL без изменений: `WHERE id = @id AND user_id = @owner`.
5. Миграция — отдельной командой/one-shot (`migrate`-команда монолита + контейнер `monolith-migrate`), не при старте веб-процесса.
6. Тесты: новый проект `legacy/monolith/tests` (.NET 8, xUnit, `WebApplicationFactory`, одноразовый Postgres-стенд как у Auth, ADR 0018): RS256 от Auth принимается (тестовый JWKS-stub), старый HS256 принимается, чужая подпись/issuer/audience/истёкший срок отклоняются, лимит запросов JWKS при неизвестном `kid`, Auth недоступен → 401 (и старт + `/api/health` без Auth). Запуск — в `make test` (+ цель `test-monolith`).
7. `gen:api`: два источника — `/api/auth/*` и `/api/me` из OpenAPI Auth, остальное — из монолита; единый сгенерированный `schema.ts`; `npm run gen:api:check` (сравнение с закоммиченным). Auth в dev-стеке доступен для генерации по loopback-порту (compose.override.yml, dev-only).
8. Доки: TECH_DEBT (Gateway без JWT-проверки → Фаза 5), ADR 0018 (состояние 4.3a), CURRENT_STATE, README.

Проверки 4.3a: `make test`, `make test-auth`, `make e2e`, `make e2e-https`, `make check-prod`; пользовательский поток не меняется.

### Итог 4.3a (2026-11-27) — ВЫПОЛНЕНО (ветка `step/4-3a-monolith-jwks`, ждёт слияния)

| Коммит | Что | Статус |
|---|---|---|
| `d731a2f` | Две JWT-схемы в монолите (HS256 + RS256/JWKS), выбор по `alg` JOSE-заголовка, `iss`/`aud` для HS256, `JwksKeyProvider` (ленивый, кэш, троттлинг `kid` 30 с, 401-не-500 при сбое), `JWT_CLOCK_SKEW_SECONDS`, one-shot `migrate`-команда | [x] |
| `e5fafdb` | Owner — строка: миграция `20261127001848_UserFilesUserIdToText` (`int`→`text`, `5`→`'5'`, FK снят), `CurrentOwner` (RS256 → `sub`, HS256 → lookup login), SQL-owner-check без изменения формы, `/api/me` для RS256 | [x] |
| `594ff91` | Тесты монолита: `legacy/monolith/tests` (.NET 8, xUnit, `WebApplicationFactory`), стенд `infra/compose.monolith-test.yml` (Postgres + SeaweedFS), 22 теста, `make test-monolith` (входит в `make test`) | [x] |
| `16a3031` | Compose: `monolith-migrate` + healthcheck `db`; dev-loopback-порты OpenAPI (18096/18097, e2e-стенды 18098–18101); `gen:api` из двух источников (`scripts/gen-api.mjs`) + `gen:api:check`; `schema.ts` (+`/api/auth/refresh`, `AuthUserDto.id?`); 6 новых env в `.env.example` | [x] |
| доки | ADR 0018 §11, TECH_DEBT TD-31 (Gateway без JWT → Фаза 5), CURRENT_STATE §17, README (gen:api) | [x] |

Проверка: `make test` (монолит-сборка 0 предупреждений; интеграция 22/22; Gateway 62/62); `make test-auth` 29/29; frontend: `gen:api` + `gen:api:check` + lint 0 + 127 unit + build; `make e2e` 32 passed + 2 skipped; `make e2e-https` 34 passed; `make check-prod` PASS; live-smoke через Gateway (HS256-поток: register/login/me/upload/models; RS256-токен Auth: `/api/me` + `/api/models`; подделка → 401; legacy `user_id` — строки в БД). Пользовательский поток не изменился.

### 4.3a.1 — Auth: ключи пользователей — GUID (ветка `step/4-3a1-auth-guid`)

Решение человека, 2026-11-27: решение 4.3a «числовой `int` id Auth» **отклонено**
(решение 2): числовая строка могла совпасть с владельцем-легаси монолита
(`sub='4'` vs `user_id='4'`), последовательный id нестабилен; `ARCHITECTURE.md`
§4.2 — GUID.

1. `AuthUser : IdentityUser<Guid>`, `IdentityRole<Guid>`, `RefreshToken.UserId : Guid`;
   `AuthUserDto.Id` — строка UUID. Ключ генерируется приложением:
   `Guid.CreateVersion7()` (где доступно в .NET 10), иначе `Guid.NewGuid()`.
   JWT `sub` — каноническая строка GUID в нижнем регистре.
2. В проде данных Auth нет: начальная миграция **пересоздаётся с нуля** —
   без цепочки `int -> Guid` (старые миграции Auth удаляются).
3. Монолит: `CurrentOwner` остаётся строкой; RS256-owner — GUID-строка,
   legacy HS256-owner — числовая строка (без изменений). Тест: файл с
   owner `'4'` невидим RS256 Auth-пользователю с любым GUID.
4. Тесты Auth (включая 8-way race, lockout-тело, ротацию) проходят без
   изменения бизнес-логики.
5. Проверки: `make test`, `make test-auth`, `make e2e`, `make e2e-https`,
   `make check-prod`; ADR 0018 §11 — решение GUID, убрать принятие
   числового совпадения.
6. Локальный dev: том `auth-db-data` пересоздаётся (локальные dev-аккаунты
   Auth теряются — принято).

### Итог 4.3a.1 (2026-11-27) — ВЫПОЛНЕНО (ветка `step/4-3a1-auth-guid`, ждёт слияния)

| Коммит | Что | Статус |
|---|---|---|
| `bceac0c` | Auth на GUID: `IdentityUser<Guid>`/`IdentityRole<Guid>`/`RefreshToken.UserId : Guid`, ключ `Guid.CreateVersion7()` в приложении, `sub` — каноническая строка GUID в нижнем регистре, `AuthUserDto.Id` — строка; начальная миграция пересоздана с нуля (`20261127125229_InitialCreate`, uuid) — без цепочки `int -> Guid` | [x] |
| `2447227` | Фикс race Auth (latent, пойман при смене таймингов): повторное чтение refresh-строки после проигранного CAS — `AsNoTracking()` (EF возвращал отслеживаемую сущность со старым `ReplacedAt = NULL` → ложный «угон» + отзыв семейства); защита `ClassifyReplayAsync` (NULL `ReplacedAt` → Invalid, семейство не отзываться) | [x] |
| `71cb469` | Тесты монолита: GUID-`sub` в RS256-тестах (было `'42'`), `DbQuery.SeedFileAsync`/`DeleteFileAsync`, новый тест: файл с owner `'4'` невидим любому Auth RS256-пользователю с GUID-`sub` | [x] |
| доки | ADR 0018 §11 (решение GUID, убрано принятие числового совпадения), CURRENT_STATE §18, `schema.ts` (`AuthUserDto.id: string \| null`) | [x] |

Проверка: `make test` (монолит 23/23, Gateway 62/62), `make test-auth` 29/29 (race стабилен: 3/3 изолированно), frontend `gen:api` + `gen:api:check` + lint 0 + 127 unit + build, `make e2e` 32 passed + 2 skipped, `make e2e-https` 34 passed, `make check-prod` PASS. Локальный том `auth-db-data` пересоздан (dev-аккаунты Auth потеряны — принято).

### 4.3b — Трафик auth через Gateway → Auth (ветка `step/4-3b-route-to-auth`)

До начала — тег `pre-auth-switch` на `main`.

1. Gateway: кластер `auth`; маршруты `/api/auth/** → auth`, `/api/me → auth`; остальные `/api/** → монолит` (без изменения остальных маршрутов).
2. Старый `AuthApiController` монолита становится недостижимым снаружи, но пока не удаляется.
3. Rate limit Gateway: расширить на `POST /api/auth/refresh` — отдельный настраиваемый лимит, по умолчанию 30/мин на клиента; `login`/`register` остаются 10/мин. Тесты, README, ADR 0011/0018.
4. Проверить доставку cookie через Gateway: `jwt` (`Path=/`) и `rt` (`Path=/api/auth`); Origin-проверка Gateway не мешает `/api/auth/**`.
5. E2E: (1) полный цикл через Gateway: register → login → библиотека → upload → просмотр → logout → `/api/me` 401 → экран логина; (2) истечение access-токена: стенд с коротким access (5 c, ClockSkew=0) → один refresh → повтор запроса без редиректа; refresh после logout → редирект на логин без петли; (3) IDOR: пользователь B не видит/не удаляет файлы A (`sub` = GUID-строка, с 4.3a.1); (4) lockout: 5 неверных паролей → одинаковые 401, верный пароль во время блокировки — 401 с тем же телом.
6. `session.spec.ts`: refresh отвечает 401 от Auth (когда нет `rt`).
7. Dev-аккаунты локальной БД монолита перестают работать (логин через Auth); старые dev-файлы остаются осиротевшими (`user_id` вида `'5'`) — не удалять (4.3c). В отчёте — SQL-подсчёт.
8. Откат: `git revert` + тег `pre-auth-switch`; проверить живым прогоном (откат маршрутов возвращает рабочий вход через монолит).

Проверки 4.3b: `make test`, `make test-auth`, `make e2e`, `make e2e-https`, `make check-prod`, живой smoke через Gateway и https-стенд.

### Итог 4.3b (2026-12-01) — ВЫПОЛНЕНО (ветка `step/4-3b-route-to-auth`, ждёт слияния)

| Коммит | Что | Статус |
|---|---|---|
| `213d3e0` | Pre-check паролей: Auth — IdentityV3 (PBKDF2-HMAC-SHA512, 100 000 итераций, соль 16 Б, subkey 32 Б, формат 61 Б) подтверждено тестами `PasswordHashTests` (32/32 в `make test-auth`); пароль не в телах ответов и не в логах; ADR 0018 §12; монолит — собственный SHA-256+salt (Identity не используется) | [x] |
| `870c5e6` | Auth: test-only `JwtOptions.ExpirySeconds` (`Jwt:ExpirySeconds` / `AUTH_JWT_EXPIRY_SECONDS`), переопределяет минуты при > 0 (п. 2 E2E-стенд короткого токена) | [x] |
| `8771e7f` | Gateway: кластер `Upstream:Auth` (fail-fast), маршруты `/api/auth/**` + точный `/api/me` → Auth (order 0), остальные `/api/**` → монолит; refresh в rate-limit со своим лимитом `RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE` (дефолт 30/60 с); `compose.e2e.yml` не публикует Auth; `.env.example` обновлён (п. 1–4) | [x] |
| `d318250` | E2E: `gateway-auth.spec.ts` (полный цикл + lockout), `short-token.spec.ts` + `playwright.short.config.ts` + `make e2e-short` (5-с токены, skew 0), `session.spec.ts` (refresh без `rt` → 401 от Auth, без петли), `auth.spec.ts` (текст 409 Auth) (п. 5–6) | [x] |
| доки | README (rate limit + `e2e-short`), ADR 0011 §6.3, ADR 0018 §13, CURRENT_STATE §19 | [x] |

- П. 2: старый `AuthApiController` монолита снаружи недостижим (не удалён — 4.3c). Проверено: через Gateway `/api/auth/*` обслуживает Auth (cookie Auth, RS256-токен), `/api/me` — Auth.
- П. 4: cookie через Gateway — `jwt` (`Path=/`, Lax) и `rt` (`Path=/api/auth`, Strict) без изменений Gateway (тест pass-through + live-смоук); Origin-проверка не мешает `/api/auth/**` (тесты: свой origin проходит, чужой — 403 до upstream).
- П. 7: dev-аккаунты монолита через Gateway не логинятся (401); SQL-подсчёт: `"Users"` = 34, осиротевшие файлы `"UserFiles"` = 24 (`user_id` `'1'`…`'34'`), GUID-владельцев 0 — **не удалены** (4.3c).
- П. 8: rollback проверен живьём на теге `pre-auth-switch` (отдельный стенд, своя подсеть/порты): register/login — HS256 через монолит снова работают через Gateway; стенд снят.
- Валидация: Gateway-тесты 72/72, `make test`, `make test-auth`, `make e2e` (34 passed), `make e2e-short` (1 passed), `make e2e-https`, `make check-prod`, live-смоук через Gateway — см. отчёт шага 4.3b.

### 4.3c — Зачистка монолита (разбит на 4.3c.1 код / 4.3c.2a подготовка данных / 4.3c.2b применение)

1. Код (4.3c.1, выполнен 2026-12-02, ветка `step/4-3c1-remove-auth-code`): удалить `AuthApiController`, `AccountService`, `PasswordService` (SHA-256+salt), `JwtService`, `AuthCookie`, HS256-ветку валидации, `/api/me`, `JWT_SECRET`/`JWT_ISSUER`/`JWT_AUDIENCE` из `.env.example` и compose (в монолите нет ASP.NET Identity — удаляется только собственный auth-код). **Отклонение от пункта 1, зафиксировано в ADR 0018 §15:** сущности `User`/`Person` + `DbSet` НЕ удаляются в 4.3c.1 — `Migrations ModelSnapshot` их ссылает, удаление автосгенерирует drop-миграцию, а 4.3c.1 миграций не создаёт; сущности заморожены (комментарии FROZEN), удаление вместе с drop-таблицами — в 4.3c.2 вместе с миграцией. [x]
2a. Подготовка данных (4.3c.2a, выполнена 2026-12-02, ветка `step/4-3c2a-data-prep` — **read-only к живым данным**, ничего не меняет в живой БД/S3; ADR 0018 §16, CURRENT_STATE §21):
   - [x] Аудит удалённых тестов: атак путаницы алгоритмов не было никогда; восстановлен `ProtectedEndpoint_WithoutCookie_Returns401` (15/15).
   - [x] `pg_dump -Fc` обеих БД в `~/backups/3dpaint/20261128-161732/` (700/600, sha256-manifest); restore во временный Postgres: оба дампа восстанавливаются, числа строк всех таблиц совпадают.
   - [x] `.gitignore`: `*.dump`, `*.sql`, `backups/`.
   - [x] Read-only инвентаризация: 24 строки `UserFiles` — все с не-GUID владельцем (GUID — 0); S3-сироты 48 объектов / 49 751 856 Б (47.4 MiB < 500 MiB); несвязанные объекты 3 (2 068 Б) — не удаляются скриптом.
   - [x] `legacy/monolith/tools/orphan-cleanup.py` (dry-run по умолчанию, `--apply` явно; guard не-GUID в SELECT и DELETE; backup-копия объектов со сверкой размера до удаления; size guard 500 MiB; идемпотентен; exit≠0 при ошибке) + `test-orphan-cleanup.sh` (T1–T4 на одноразовом стенде — все проверки прошли).
   - [x] Миграция `20261128170914_DropUsersAndPersons` (drop `"Persons"`/`"Users"`; `Down()` пересоздаёт таблицы) — **создана, на живую БД НЕ применена**; сущности `User`/`Person` удалены из модели, snapshot обновлён; репетиция на восстановленной копии: up (таблицы удалены, `UserFiles` на месте) и down (таблицы пересозданы); `MigrationPreservationTests` — 15/15.
2b. БД (4.3c.2b, **по отдельной явной команде человека — необратимо**): свежий `pg_dump` → `migrate` в живой БД → `orphan-cleanup.py --mode dry-run` (сверка с инвентаризацией) → `--mode apply` (backup-копия 48 объектов + удаление строк/объектов) → smoke-проверки. По 3 несвязанным объектам и сроку хранения бэкапов — решение человека. [ ]
3. Тег `pre-auth-cleanup` (создан на `main` перед 4.3c.1); откат кода — тег; откат БД — восстановление из бэкапа (4.3c.2b).

---


---

## Исходные (детальные) чек-листы фаз, заменённые компактной версией в `IMPLEMENTATION_PLAN.md`

## Фаза 4. Auth Service

**Цель:** аутентификация вынесена в отдельный сервис, остальные проверяют JWT локально.

- [x] ADR 0007 (JWT RS256 + JWKS). → Дополнен ADR 0018 (4.1: ключи, ротация, kid=thumbprint, тестовая стратегия).
- [x] Создать `services/auth` (ASP.NET Core Web API, ASP.NET Identity, свой `DbContext`, миграции). → 4.1: `services/auth`, .NET 10, свой PostgreSQL (своя БД/пользователь), миграции — only one-shot `auth-migrate`.
- [ ] Эндпоинты: `register`, `login`, `refresh`, `logout`, `me` (см. `ARCHITECTURE.md`, п. 7.2). → 4.1: `register`/`login`/`logout`/`me` (+ `/.well-known/jwks.json`); `refresh` — 4.2.
- [ ] Выпуск JWT (RS256, 15 мин), refresh-токен с ротацией (httpOnly cookie), `/.well-known/jwks.json`. Ключи из секрета/переменной окружения, не из репозитория. → 4.1: JWT RS256 15 мин, JWKS, opaque refresh-токен в cookie `rt` (хэш в БД); ротация refresh — 4.2. Ключи RS256: dev — генерация в named volume, prod — fail-fast без ключа (ADR 0018).
- [x] ~~**Миграция пользователей**~~ — **отменено (2026-11-22)**: в проде нет пользователей, которых нужно сохранить. Auth Service создаётся сразу на ASP.NET Identity со стандартным хэшером (PBKDF2); SHA-256-хэши монолита не мигрируются.
- [ ] Gateway: маршруты `/api/auth/*` → Auth; проверка JWT на защищённых маршрутах; rate limiting на `login`/`register`.
- [ ] Блокировка аккаунта после N неудачных входов (ASP.NET Identity `LockoutOptions`: `DefaultLockoutTimeSpan` 15 мин, `MaxAccessFailedAttempts` 5) — на Auth Service; до Фазы 4 монолит не блокирует (см. TD-17).
- [ ] Дurable rate-limit-счётчик (Redis или аналог), если Gateway масштабируется в несколько реплик — сейчас in-memory (TD-25, ADR 0011 §6.2: N реплик = N× лимит).
- [ ] Монолит: заменить cookie-аутентификацию на проверку JWT по JWKS (на переходный период допустим режим «cookie ИЛИ JWT»).
- [ ] Frontend: обновить вход/выход/refresh, хранение access-токена в памяти.
- [ ] Тесты: unit для выдачи токенов; интеграционные (Testcontainers) для `register → login → refresh → me`; негативные (неверный пароль, просроченный токен, повторное использование refresh-токена).

**Готово, когда:** вход и регистрация идут через Auth; существующие пользователи входят со своими паролями (или по согласованной процедуре); монолит и Gateway не обращаются к Auth на каждый запрос.
**После подтверждения:** удалить из монолита auth-код (логин/регистрация/пароли — `AuthApiController`, `AccountService`, `PasswordService`; в монолите нет ASP.NET Identity; см. 4.3c).

---

---

