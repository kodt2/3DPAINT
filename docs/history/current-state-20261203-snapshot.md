# CURRENT_STATE.md — полная копия до компактирования (снимок 2026-12-03)

> Архивный снимок `docs/CURRENT_STATE.md` в состоянии до компактирования (2026-12-03),
> включая все разделы 0–30 (пошаговые описания состояния кода).
> Заменён компактным `docs/CURRENT_STATE.md` (текущее состояние + последние действия).
> Снимок не обновляется; фактическое состояние кода — по новому файлу и по коду.

---

# Текущее состояние системы (Phase 0)

> Дата обследования: 2026-11-22. Ветка: `microservises` (коммит `0edd479`).
> Метод: чтение кода + реальная сборка/запуск в Docker + прогон сценариев через curl и headless-браузер (Playwright).
> Код при обследовании **не изменялся** (кроме локального, не трекимого `.env`).

## 0. Кратко

Монолит ASP.NET Core MVC (net8.0) + PostgreSQL + MinIO (S3 API) + Three.js.
Реализованы: регистрация, логин (JWT в httpOnly-cookie), «библиотека ассетов» (список своих файлов, загрузка 3D-файлов в S3, генерация presigned URL).
**Не реализованы** (хотя заявлены в README/ARCHITECTURE): «локальный ИИ-агент» (сегментация/раскраска по номерам) — кода нет вообще; logout; скачивание/удаление файлов; реальные превью (миниатюра — SVG-заглушка); health-эндпоинты; тесты; CI.

Уточнение по AGENTS.md («две БД»): в системе **одна** СУБД (PostgreSQL) + объектное хранилище MinIO (S3). Второй RDBMS нет.

## 1. Версия .NET и ключевые NuGet-пакеты

- **Таргет:** `net8.0` (проект `LoginAndReg.csproj`), **Dockerfile:** `mcr.microsoft.com/dotnet/sdk:8.0` (build) + `mcr.microsoft.com/dotnet/aspnet:8.0` (runtime).
- Nullable: `disable` (т.е. **выключен**), TreatWarningsAsErrors: выключен. Сборка даёт 7 предупреждений (CS8618, CS0169, CS0618) и 0 ошибок.
- **`global.json` нет** — версия SDK определяется из Dockerfile (8.0).

| Пакет | Версия | Зачем используется |
|---|---|---|
| Microsoft.EntityFrameworkCore | 8.0.4 | ORM |
| Npgsql.EntityFrameworkCore.PostgreSQL | 8.0.4 | провайдер PostgreSQL |
| MinIO (SDK) | 7.0.0 | объектное хранилище (S3 API) |
| System.IdentityModel.Tokens.Jwt | 8.15.0 | формирование/валидация JWT |
| Microsoft.AspNetCore.Authentication.JwtBearer | 8.0.0 | авторизация по JWT (cookie + Bearer) |
| Microsoft.AspNetCore.Mvc.NewtonsoftJson | 8.0.0 | JSON-сериализация (Newtonsoft) |
| Microsoft.EntityFrameworkCore.Tools | 8.0.4 | CLI-инструменты EF (миграции) |

(с шага 4.0) Зависимость `System.Reactive` (6.0.1) удалена — была мёртвой (TD-10), ссылок в коде нет (проверено поиском + сборкой).

Сборка: `dotnet build` (в Docker) — **успешно**, 5 предупреждений:
- CS8618 (×5): неинициализированные non-nullable свойства в `RegistrationViewModel`/`LoginViewModel` (Razor-ViewModel'ы, nullable не включён) — предсуществующие, «на пустом месте».
- CS0618 (×5): устаревшие конструкторы `JsonWebTokenHandler`/`SecurityTokenDescriptor` в `AccountService` (HMACSecurityKey).

(с шага 4.0) Предупреждения CS8618/CS0169 для `AccountService._fileStorageService` и `FileUploadViewModel` исчезли: мёртвое поле и ViewModel удалены (TD-7).

## 2. Базы данных / хранилища

| Хранилище | Что | Подключение (без паролей) |
|---|---|---|
| PostgreSQL 15 (`postgres:15-alpine`) | одна БД с 3 бизнес-таблицами + `__EFMigrationsHistory` | `Host=login_reg_db;Port=5432;Database=${DB_NAME};Username=${DB_USER}` — в `.env.example`: `DB_NAME=DB`, `DB_USER=USER`, пароль из `DB_PASSWORD` (в `.env`). Локально (appsettings.Development.json): `Host=127.0.0.1;Port=5432;Database=mydb;Username=myuser` |
| MinIO (S3 API) | пользовательские 3D-файлы + SVG-«миниатюры» | `http://storage:9000`, AccessKey `${MINIO_ROOT_USER}` (в `.env.example`: `MINIOADMIN`), бакет `${MINIO_BUCKET}` (в `.env.example`: `USERDATA` — **невалидное имя бакета**, см. TD-2) |

- **Нарушение «свои миграции у каждого сервиса» сейчас не применимо** — сервисов нет, один `DbContext`: `AppDbContext` (`data/AppDbContext.cs` — странное расположение, см. TD-9).
- **Миграции применяются автоматически при старте** приложения (`app.Database.Migrate()` в `Program.cs`), а не отдельной командой. Единственная миграция: `20260421091456_InitialCreate`.
- Имена таблиц сохраняют регистр (EF цитирует: `"Users"`, `"Persons"`, `"UserFiles"`).

### Сущности и связи

| Сущность | Поля | Связи |
|---|---|---|
| `User` | `id` (int, PK, identity), `login` (unique, required), `password_hash` (required), `salt` (required) | 1—N → `UserFile` (FK `UserFiles.user_id`, **OnDelete.Cascade**) |
| `Person` | `id` (int, PK, identity), `user_id` (int), `full_name` (required), `birth_date` (Date) | 1—1 с `User` **только на уровне приложения** — в БД **нет FK-ограничения** на `user_id` (TD-8) |
| `UserFile` | `id` (Guid, PK, `Guid.NewGuid()`), `user_id` (int, FK→Users, cascade), `file_name` (unique в пределах user), `storage_path` (required), `thumbnail_path`, `file_size` (long), `created_at` (DateTimeOffset) | N—1 → `User` |

Создание `Person` выполняется в той же транзакции, что и `User` (регистрация).

## 3. Контроллеры и маршруты

> **С 3d.2 (2026-11-25) Razor удалён из монолита** (ADR 0017): строки ниже для `/`, `/Account/*`, `/Home/Index`, `wwwroot/*` больше не обслуживаются монолитом — это **исторический baseline**. Эти пути теперь отдаёт Gateway: `/` и старые Razor-пути `/Home/**`, `/Account/**` → `302 /spa/`, прочее неизвестное → `404`. Живые маршруты монолита — только JSON `/api/**` (см. строки `api/*` ниже и §13).

| Маршрут | Метод | Что делает | Auth |
|---|---|---|---|
| `/` | GET | редирект на `/Account/Auth` | публичный |
| `/Account/Auth` | GET | страница логина/регистрации (Razor) | публичный |
| `/Account/Login` | POST | проверка пароля (SHA-256(password + соль), см. ниже), выдаёт JWT (60 мин) в httpOnly-cookie `jwt`; JSON `{success, message, redirectUrl:"/Home/Index"}` | публичный |
| `/Account/Register` | POST | валидация (FluentValidation: FullName/BirthDate/Login/Password, Password≥6), создаёт `User`+`Person`; JSON `{success, message}` | публичный |
| `/Home/Index` | GET | главная страница — «библиотека ассетов» (Razor) | **JWT** |
| `/api/files` | GET | JSON-список файлов текущего пользователя: `id, fileName, fileSize, createdAt, previewUrl` (presigned 30 мин), `thumbnailUrl` (presigned 30 мин) | **JWT** |
| `/api/files/upload` | POST | multipart `file`: whitelist расширений из конфига `ALLOWED_UPLOAD_EXTENSIONS` (дефолт `.glb`, шаг 4.0; нормализация: точка/регистр/дубли) + размер ≤ `MAX_UPLOAD_BYTES` (дефолт 100 MiB, ADR 0015; body-уровень = лимит + 1 MiB envelope, превышение envelope — «голый» 413, превышение лимита — `413 ProblemDetails` `File too large`); (с 3c.4) для `.glb` — проверка заголовка GLB (magic `glTF`, версия 2, длина ≤ размеру файла и ≤ 64 MiB), иначе `400 ProblemDetails` `Invalid GLB file`; пишет файл в S3 (`{userId}/{fileId}{ext}`) и SVG-заглушку (`{userId}/thumbnails/{fileId}.svg`); JSON-ответ как в `/api/files` | **JWT** |
| `/api/config` | GET | (с 3c.4, ADR 0015) публичная конфигурация SPA: `{maxUploadBytes, allowedUploadExtensions}` — лимит тот же `MAX_UPLOAD_BYTES`, список расширений — **тот же единый источник**, что валидирует сервер (`FileStorageService`, из `ALLOWED_UPLOAD_EXTENSIONS`, шаг 4.0): SPA и сервер не могут расходятся | публичный |
| `/api/models` | GET | (с шага 3c.2, ADR 0013) страница моделей текущего пользователя: `items` (`id, name, sizeBytes, createdAt, thumbnailUrl` — presigned по публичному эндпоинту), `page, pageSize, totalCount, totalPages`; `pageSize` 1..100 (дефолт 20), иначе `400` ProblemDetails; сортировка — новые сначала | **JWT** |
| `/api/models/{id}` | GET | (с шага 3c.2) деталь модели: как карточка + `downloadUrl` (presigned); чужой/несуществующий `id` — `404` (owner-check в SQL) | **JWT** |
| `/api/models/{id}` | DELETE | (с шага 3c.2) удаление записи + S3-объектов (оригинал + thumbnail; сначала S3, потом БД, ошибка S3 — `500`); повторный `DELETE` — `404` (идемпотентность); чужой `id` — `404` | **JWT** |
| `wwwroot/*` | GET | статика (см. §6) | публичный |

Прочее:
- (до 3c.2) не было logout, refresh, `/api/auth/me`, удаления файлов; теперь: `POST /api/auth/logout`, `GET /api/me` (с 3c.1), удаление — `DELETE /api/models/{id}` (с 3c.2). Скачать отдельным эндпоинтом нельзя — только presigned URL.
- **Нет** health-эндпоинтов (`/health/live`, `/health/ready` отсутствуют).
- `UseHttpsRedirection()` подключён, но HTTPS-эндпоинт не опубликован — фактически ничего не делает (в проде TLS режет внешний nginx, конфига которого **нет в репозитории**, см. README).
- В режиме `Production` обработчик исключений указывает на `/Home/Error`, **которого не существует** (нет такого action в `HomeController`) → необработанное исключение = 500 с пустым телом (TD-5).
- CORS в коде не настроен; rate-limiting отсутствует (логин/регистрация ограничены на Gateway с шага 3c.1a, ADR 0011 §6.2).
- (с шага 3b.0) Middleware монолита: state-changing запрос (`POST/PUT/PATCH/DELETE`) на `/api/**` **с телом** обязан приходить с `Content-Type: application/json`, иначе `415` (ProblemDetails). Исключение — эндпоинты с form-параметрами (`POST /api/files/upload`); мутации без тела не проверяются (см. ADR 0011 §6).
- (с шага 3b.0) OpenAPI (`/swagger/**`) отдаётся **только при `ASPNETCORE_ENVIRONMENT=Development`**; в Production-подобных стэках — `404`. Dev-стэк задаёт окружение через `infra/.env` (`ASPNETCORE_ENVIRONMENT=Development`); настройка `OpenApi:Enabled` удалена.
- (с шага 3c.1) JSON auth API для SPA (`Controllers/AuthApiController.cs`, `[AllowAnonymous]`): `POST /api/auth/login` (`{login, password}` → `AuthUserDto`, неудача — `401` ProblemDetails), `POST /api/auth/register` (`{fullName, birthDate, login, password}` → `201` + `AuthUserDto`; занятый login — `409`; валидация — `400` с `errors`), `POST /api/auth/logout` (`204`, удаляет cookie). `GET /api/me` теперь типизирован (`AuthUserDto`, `401` — ProblemDetails). Парольные проверки идут через тот же `IAccountService`, что и Razor-экраны (хранирование паролей не менялось).

## 4. Механизм аутентификации

- **Не ASP.NET Identity.** Собственная схема в `Services/AccountService.cs`:
  - пароль: `SHA-256(password + соль)` (`PasswordService.HashPassword`: одна итерация SHA-256 по UTF-8(`password + salt`), результат Base64), соль — 16 байт (Base64). **Быстрое хеширование без растяжки** (нет PBKDF2/bcrypt/argon2), без ASP.NET Identity — см. TD-12.
  - JWT HS256 (HMAC), секрет `JWT_Secret` (env; в `.env.example` — дефолтный dev-секрет), срок **60 минут**, единственная полезная claim — `ClaimTypes.Name` (= логин, `unique_name`). **Нет** roles, refresh-токенов, issuer/audience не валидируются (`ValidateIssuer=false`, `ValidateAudience=false`), проверяются только срок и подпись.
- Токен отдаётся **в httpOnly-cookie `jwt`** (`Secure`, path `/`). Браузерный клиент (`wwwroot/js/auth-logic.js`) использует `fetch` + `credentials: 'same-origin'`, localStorage не использует.
- Сервер также принимает стандартный заголовок `Authorization: Bearer` (дефолт JwtBearer).
- `[Authorize]` — на `HomeController` и `UserFilesController`; cookie подставляется в заголовок через `JwtBearerOptions.OnMessageReceived`.
- **Баг UI (TD-4):** поле «Email» формы логина имеет `type="email"`, а при регистрации логин — произвольная строка (`type="text"`). Пользователь с не-email логином **не может войти через UI** (клиентская валидация email блокирует отправку).
- (с шага 3c.1) Опции cookie собраны в одном месте — `Services/AuthCookie.cs` (`AuthCookie.CreateOptions()`: имя `jwt`, `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`); Razor-контроллер и JSON `AuthApiController` используют их оба, флаги совпадают.
- (с шага 3c.1) Logout реализован как JSON-эндпоинт `POST /api/auth/logout` (удаляет cookie) — для SPA. Razor-кнопки «Выйти» по-прежнему нет (TD-6).

## 5. Где и как хранятся загруженные 3D-файлы

- **Объектное хранилище** (MinIO, S3 API), бакет `userdata` (по appsettings-дефолту; в `.env.example` — `USERDATA`, что ломает загрузку, TD-2).
- Ключи: `{userId}/{fileId}{ext}` (файл) и `{userId}/thumbnails/{fileId}.svg` (миниатюра).
- Доступ из браузера — только **presigned URL** (GET, срок 30 минут).
- **Загрузка:** браузер → web-сервис (multipart; с 3c.4 максимум = `MAX_UPLOAD_BYTES`, та же переменная, что и у Gateway, дефолт 100 MiB, ADR 0015; body-лимиты Kestrel `MaxRequestBodySize`/`MultipartBodyLengthLimit` = лимит + 1 MiB envelope; **весь multipart буферизуется в памяти** — `MemoryBufferThreshold = int.MaxValue`, см. TD-13) → S3.
- **Валидация:** расширение, размер и (с 3c.4, только для `.glb`) заголовок GLB (magic/версия/длина — до записи в S3 и БД). **Нет** проверки содержимого дальше заголовка, лимитов полигонов, таймаутов (ADR 0015).
- **Миниатюра — не превью геометрии:** генерируется статичный SVG-заглушка (`ThumbnailService`), в UI поверх неё идёт декоративная JS-анимация «генерации превью» (TD-18).
- **Критический баг (TD-3):** presigned URL содержит **внутренний hostname** `http://storage:9000/...` — из браузера (внешняя сеть) хост не разрешается: `net::ERR_NAME_NOT_RESOLVED`. Предпросмотр 3D-модели у пользователя **не работает** (проверено headless-браузером, см. скриншот `docs/screenshots/home-model-preview-broken.png`). Изнутри docker-сети URL валиден.
- Загруженные файлы **не удаляются** ни приложением, ни ручным API (нет endpoint'а удаления).
- Объём данных в проде: **не определён из репозитория** — вопрос для человека (см. §9).

## 6. Содержимое `data/` и `wwwroot/`

> **С 3d.2 (2026-11-25) `wwwroot/` удалён** (ADR 0017): таблица ниже — исторический baseline. Статика Razor-UI (15M) больше не в репозитории и не в образе монолита; SPA несёт свои ассеты через nginx (`/assets/**`).

### `data/`
- `AppDbContext.cs` — единственный файл; фактический `DbContext` (смешение кода и «данных», TD-9).

### `wwwroot/` (всё закоммичено в git)

| Контент | Путь | Размер (git) |
|---|---|---|
| **Своя** CSS/JS | `css/site.css`, `css/home-dashboard.css`, `js/site.js`, `js/auth-logic.js`, `js/auth-visuals.js`, `js/home-dashboard.js`, `favicon.ico` | ~50 КБ |
| Демо-модель (декор экрана логина) | `models/auth-object.glb` | **3.7 МБ** (TD-15) |
| **Библиотеки** (закоммичены, TD-1) | `lib/bootstrap/` (css+js, 5.3.3) | **8.4 МБ** |
| | `lib/jquery/` (3.7.1) | 920 КБ |
| | `lib/jquery-validation/` (1.19.5) | 168 КБ |
| | `lib/jquery-validation-unobtrusive/` (3.3.11) | 40 КБ |
| | `lib/three/` (`three.module.js` 0.161.0, `GLTFLoader.js`, `BufferGeometryUtils.js` — ESM, без бандлера) | 1.3 МБ |

- Стек фронтенда: Razor-вью + ванильный JS (модули), jQuery + jquery-validation (unobtrusive), Bootstrap 5, Three.js (WebGL, GLTFLoader) — **без Vite/TS/сборщика**.
- В `LoginAndReg.csproj` есть ссылка на несуществующую папку `wwwroot\Новая папка` (TD-10).

## 7. «Локальный ИИ-агент»

**В репозитории ИИ-агента и какого-либо кода сегментации/раскраски нет.**
- README: «Система сегментации для раскраски по номерам: **В разработке**».
- Кнопки «Перейти в модуль покраски» / «Перейти в модуль заказа» в `home-dashboard.js` — заглушки (`alert('Модуль находится в разработке...')`).
- Служебные кнопки Google/GitHub/Discord на экране авторизации — декоративные, backend отсутствует.
- Никаких Python-сервисов, очередей, моделей в репозитории нет.

## 8. Итоги baseline-проверки (2026-11-22)

### Как запускалось
1. `docker compose build` — **успех** (7 предупреждений, 0 ошибок).
2. `docker compose up` **в чистом виде падает**: образ `minio/minio` **больше не публикуется в Docker Hub** (pull 404; `quay.io/minio/minio` требует авторизацию, bitnami/minio — репозиторий пуст). В baseline-запуске MinIO заменён временным S3-совместимым хранилищем **SeaweedFS** (`chrislusf/seaweedfs`, порт 9000) через compose-override **вне репозитория** (`/tmp/baseline-override.yml`); порт веб-приложения временно `127.0.0.1:18080` (порт 8080 хоста занят другим процессом).
3. После `up`: миграция PostgreSQL применилась автоматически; все 3 контейнера healthy/running; логи web без ошибок.

### Прогон сценариев (curl + headless Chromium)

| # | Сценарий | Результат на текущем коде |
|---|---|---|
| 1 | `GET /` → редирект на `/Account/Auth`, страница 200, WebGL-canvas с демо-моделью отрендерился | ✅ |
| 2 | Регистрация нового пользователя (уникальный логин) | ✅ 200; в БД `Users`+`Persons` |
| 3 | Регистрация с дублирующимся логином | ✅ 409 + сообщение |
| 4 | Логин с неверным паролем | ✅ 401 |
| 5 | Логин с верными данными | ✅ 200 + httpOnly-cookie `jwt` (Secure), payload: `unique_name, nbf, exp, iat` |
| 6 | `GET /Home/Index` с JWT | ✅ 200 (dashboard) |
| 7 | `GET /Home/Index`, `GET /api/files` без JWT / с невалидным JWT | ✅ 401 |
| 8 | Загрузка валидного `.glb` (3.7 МБ) | ✅ 200; объект в S3, строка в `UserFiles`, presigned URL |
| 9 | Загрузка `.exe` (расширение вне whitelist) | ✅ 400 |
| 10 | `GET /api/files` — список только своих файлов | ✅ 200, JSON |
| 11 | Presigned URL: доступ изнутри docker-сети | ✅ 200 |
| 12 | **Presigned URL: доступ из браузера (внешняя сеть)** | ✅ **решено в шаге 3.0 (2026-11-22):** presigned URL подписываются с публичного S3-эндпоинта (`PUBLIC_S3_ENDPOINT`), из хоста и браузера → 200. В baseline было ❌ (TD-3: `storage:9000` не резолвится) |
| 13 | Статика: js/css/lib, `.glb` с content-type `model/gltf-binary` | ✅ 200 |
| 14 | UI: логин с не-email логином | ✅ **решено в шаге 1.0 (2026-11-22):** `type="email"` → `type="text"` (TD-4). Полный UI-сценарий (логин → dashboard → загрузка → карточка файла) работает |
| 15 | UI: превью 3D-модели в карточке | ✅ **работает после шага 3.0 (2026-11-22):** превью-карточки загружаются из публичного S3 в браузере (скриншот `step3-dashboard-preview.png`). В baseline было ❌ из-за #12 (пустая область). Примечание: в текущем Razor-UI превью — это SVG-заглушки (`<img>`), ветка Three.js/canvas для загруженных файлов не выполняется (карточка всегда имеет thumbnail) — для нового фронтенда 3D-вьюер будет новой функцией (см. инвентарь, раздел 11) |
| 16 | **Прямой upload в S3 из браузера (presigned PUT)** — сценарий будущего SPA-флоу (Фаза 3/5): страница `http://127.0.0.1:18080` выполняет `fetch(presignedUrl, {method: PUT})` прямо в S3 (CORS разрешён) | ✅ **добавлен и пройден в шаге 3.0 (2026-11-22):** PUT из headless Chromium → 200, объект в S3 цел (сверено содержимое); preflight с разрешённым origin → 200, с чужим → 403 |

**Вывод (актуальный на 2026-11-22, после шага 3.0):** регистрация/логин/библиотека файлов/превью/прямые S3-операции из браузера работают. В baseline было три бага: образ MinIO недоступен (решено TD-14 → SeaweedFS, шаг 1.0), 500 из-за имени бакета (решено TD-2, шаг 1.0), `type="email"` (решено TD-4, шаг 1.0) и presigned из браузера (решено TD-3, шаг 3.0).

Скриншоты: `docs/screenshots/auth-page.png`, `docs/screenshots/home-model-preview-broken.png` (baseline), `docs/screenshots/step3-dashboard-preview.png` (после шага 3.0).

## 9. Ответы на открытые вопросы ARCHITECTURE.md §12 (столько, сколько известно из кода)

1. **Какие СУБД и две БД?** Одна СУБД — PostgreSQL 15 (БД из `DB_NAME`, в example `DB`), в ней: `Users`, `Persons`, `UserFiles`, `__EFMigrationsHistory`. «Вторая БД» — это MinIO (объектное хранилище, бакет `userdata`), не RDBMS.
2. **Где лежат файлы?** MinIO, ключи `{userId}/{fileId}{ext}` и `{userId}/thumbnails/{fileId}.svg`; метаданные в `UserFiles`. **Количество/размер файлов в проде — неизвестно из репозитория, вопрос для человека.**
3. **Форматы:** (с шага 4.0) whitelist из конфига `ALLOWED_UPLOAD_EXTENSIONS` (дефолт `.glb` — единственный валидный формат); клиентский и серверный whitelist — единый источник `UploadOptions.AllowedExtensions` (`/api/config` отдаёт тот же список, что валидирует `FileStorageService`).
4. **Версия .NET:** 8.0.
5. **Есть ли пользователи/данные, которые нельзя потерять?** **Неизвестно из репозитория** — вопрос для человека (продакшен: 3dpaint.tw1.su).
6. **Google/GitHub-провайдеры?** В коде только декоративные кнопки. **Нужны ли они — вопрос для человека.**
7. **Максимальный размер файла:** (с 3c.4) `MAX_UPLOAD_BYTES`, дефолт 100 MiB — одна переменная для Gateway и монолита (ADR 0015); до 3c.4 монолит хардкодил 500 MiB, Gateway — 100 MiB. Лимит не секрет (отдаётся в `GET /api/config`).
8. **Модуль покраски?** Не реализован (кнопка-заглушка). **Что именно должно делать — вопрос для человека.**
9. **Первая версия AI-сервиса?** Кода нет вообще. **Скоуп — вопрос для человека.**

## 10. Чек-лист ручной проверки (использовать после КАЖДОГО шага миграции)

Сценарии 1–15 из §8 — обязательный чек-лист. Минимальный набор (быстрый прогон):

- [ ] `docker compose ... up -d --build` — все контейнеры поднялись, web отвечает.
- [ ] `GET /Account/Auth` → 200.
- [ ] Регистрация нового логина → 200; дубликат → 409.
- [ ] Логин с верным паролем → 200 + cookie `jwt`; неверный → 401.
- [ ] `GET /Home/Index` с cookie → 200; без → 401.
- [ ] (с 5.5) Presigned-флоу: `POST /api/models` (create) → `201 {id, uploadUrl}`; `PUT uploadUrl`; `POST /api/models/{id}/complete` → `200`; строка в `Models` (`Uploaded`/`Active`), объект в объектном хранилище.
- [ ] (с 5.5) `POST /api/models` (create) с плохим расширением → `400 ProblemDetails`; строки в БД и объекта нет.
- [ ] `GET /api/models` → только свои модели, валидные presigned-ссылки (`thumbnailUrl`).
- [ ] Presigned URL открывается **из браузера** (проверять с хоста, не из docker-сети!).
- [ ] Статика (js/css) отдаётся, `.glb` — с content-type `model/gltf-binary`.
- [ ] (по мере фаз) health-эндпоинты сервисов → 200.
- [ ] (с шага 3a) `GET /spa/` → SPA (title `3DPAINT`); deep-link `GET /spa/любой/путь` → 200 (SPA-fallback).
- [ ] (с шага 3a) `GET /api/health` → 200 JSON; `GET /api/me` без cookie → 401 **JSON**; с cookie → 200.
- [ ] (с шага 3b.0) `POST /api/**` с `Origin` чужого сайта / без `Origin` → **403** `application/problem+json` (проверка на Gateway, до монолита).
- [ ] (с шага 3b.0) `POST /api/**` с телом и `Content-Type: text/plain` (при правильном `Origin`) → **415** (с 5.5 исключений на form-эндпоинты нет — multipart удалён).
- [ ] (с шага 3b.0) `GET /swagger/v1/swagger.json` в dev-стэке → 200; в Production-подобном → 404.
- [ ] (с шага 3b.0) Razor-формы работают как раньше (логин/регистрация через `/Account/Auth`), т.к. Origin-проверка не трогает не-`/api` пути.
- [ ] (с шага 3c.4) `GET /api/config` без cookie → 200 `{maxUploadBytes, allowedUploadExtensions}`.
- [ ] (с 5.2) `complete` с не-GLB (не magic `glTF`) → `422 ProblemDetails`, модель `Failed` (`not_glb`), объект удалён.
- [ ] (с 5.5) `POST /api/models` (create) с `sizeBytes` > `MAX_UPLOAD_BYTES` → `400 ProblemDetails` (`превышает лимит`) как через Gateway, так и в Models напрямую (E2E: `e2e/library.spec.ts`, `E2E_MODELS_URL`).
- [ ] (с шага 3c.4) SPA: `/spa/library` — панель загрузки (кнопка + drag&drop), очередь, прогресс, отмена/повтор; `.stl`/пустой/больший лимит файл отклоняется **до** отправки; отмена загрузки не оставляет модели в библиотеке (`e2e/upload.spec.ts`).
- [ ] (с шага 3c.1a) `POST /api/auth/login` 11 раз подряд от одного клиента → первые 10 доходят до монолита, 11-й → **429** `application/problem+json` + заголовок `Retry-After` (rate limit Gateway, ADR 0011 §6.2).
- [ ] (с шага 3c.2) `GET /api/models` (JWT) → только свои модели, `pageSize=1000` → **400**; без cookie → **401**.
- [ ] (с шага 3c.2) `GET`/`DELETE /api/models/{чужой-id}` от другого пользователя → **404** (не 403), модель владельца на месте.
- [ ] (с шага 3c.2) `DELETE /api/models/{id}` → **204**; повторный `DELETE` → **404**; старый presigned URL после удаления не открывается.
- [ ] (с шага 3c.2) `/spa/library`: список с превью и пагинацией, удаление с подтверждением; DTO без `storage:`, S3-ключей-полей и данных владельца (E2E: `make e2e`).
- [ ] (с шага 3c.3) `/spa/models/{id}`: GLB-модель рендерится (canvas, камера по bounding box, OrbitControls), инфо-панель (вершины/треугольники/меши/материалы/текстуры/размеры/UV); чужая модель → «Модель не найдена»; битый GLB → «Файл повреждён»; не-GLB (.stl/.obj/.step/.stp) → уведомление + «Скачать» (с шага 4.0 недостижимо через upload — сервер отклоняет 400 до записи; покрытие — unit `ViewerPage.test.tsx`, E2E `e2e/viewer.spec.ts` проверяет server-side отказ `.stl`).
- [ ] (с шага 3c.1a) после 429 от rate limiting окно **открывается** через `RATE_LIMIT_WINDOW_SECONDS` (65 с) — следующий запрос доходит до монолита (401/200, не 429; проверено live, ADR 0016 §4.2).
- [ ] (шаг H) `make up-https` → сайт и S3 только через Caddy: `https://localhost:443/health/ready` → 200 (внутренний CA), наружу опубликованы только порты Caddy; HSTS-заголовка в lan-режиме **нет** (prod-only); `make e2e-https` — 30/30 (Draco-модель по HTTPS, декодеры с origin сайта, presigned S3 только https, без mixed-content/CORS-ошибок), plain `make e2e` не тронут.

## 11. Инвентарь экранов (составлен 2026-11-23, шаг 3a; субагент + сверка главным агентом)

Маршрутизация монолита — conventional (`{controller=Account}/{action=Auth}/{id?}`), `ViewBag` не используется. Всего `.cshtml`: 5 (2 экрана + 2 layout + `_ViewImports`).

### 11.1 Экраны

| # | Экран (View) | Маршрут | JS (свой) | JS (чужой) | Вызовы в бэкенд | Данные | Примечания |
|---|---|---|---|---|---|---|---|
| E1 | `Views/Account/Auth.cshtml` (layout `_AuthLayout`) | `GET /` и `GET /Account/Auth` (публично) | `js/auth-logic.js` (формы, fetch, табы), `js/auth-visuals.js` (модуль: Three.js-фон) | Three.js r157 + GLTFLoader (`lib/three/`), шрифт Inter (Google Fonts) | `POST /Account/Login`, `POST /Account/Register` (FormData) | ViewModel'ов на GET нет; на POST: `LoginViewModel{Login,Password}`, `RegistrationViewModel{FullName,BirthDate,Login,Password}` → сущности `User`, `Person` | Декоративные: кнопки Google/GitHub/Discord, «Забыли пароль?». Three.js-фон: модель `wwwroot/models/auth-object.glb` (fallback — wireframe-икосаэдр), parallax, материалы реагируют на заполнение форм. Весь CSS экрана — инлайн в `_AuthLayout` (~590 строк) |
| E2 | `Views/Home/Index.cshtml` (layout `_HomeLayout`) | `GET /Home/Index` (**JWT**) | `js/home-dashboard.js` (модуль: сайдбар, upload-drawer, drag&drop, валидация, карточки, per-card Three.js-сцены) | Three.js r157 + GLTFLoader (`lib/three/`), шрифт Inter | `GET /api/files`, `POST /api/files/upload` | ViewModel'а нет; данные из `UserFiles` (`id, fileName, fileSize, createdAt, previewUrl, thumbnailUrl` — presigned 30 мин) | Профиль в сайдбаре — хардкод («Алексей С.»); кнопки «покраска»/«заказ» — заглушки без обработчиков; «pipeline» загрузки — визуальный (`await wait(450)`); превью карточек — **SVG-заглушки** (`<img>`), ветка Three.js/canvas для загруженных файлов не выполняется |

Layout'ы: `_HomeLayout` (только Google Fonts + `css/home-dashboard.css`), `_AuthLayout` (Google Fonts + инлайн-<style> + `#bgCanvas`).

### 11.2 Мёртвый/мусорный код в `wwwroot` (для 3d)

| Файл | Статус |
|---|---|
| `js/site.js` | Пустой placeholder, нигде не подключается |
| `lib/three/BufferGeometryUtils.js` | Нигде не импортируется |
| `lib/bootstrap/` (v5.3.3) | Нигде не подключается |
| `lib/jquery/` (v3.7.1), `lib/jquery-validation/`, `lib/jquery-validation-unobtrusive/` | Нигде не подключаются |
| `css/site.css` | Нигде не подключается |
| `models/README.md` | Пустой файл |

### 11.3 Экран → JSON-эндпоинты, которые понадобятся SPA (без реализации, кроме отмеченных)

| Экран SPA | Нужные JSON-эндпоинты монолита | Статус (шаг 3a) |
|---|---|---|
| `/spa/` (каркас, connection-check) | `GET /api/health` (публичный), `GET /api/me` (JWT) | ✅ добавлены (`ApiStatusController`) |
| Вход/регистрация (E1) | `POST /api/auth/login`, `POST /api/auth/register`, `POST /api/auth/logout`, `GET /api/me` | ✅ сделано в 3c.1 (`AuthApiController`, типизированные OpenAPI-ответы; SPA-экраны `/spa/login`, `/spa/register`) |
| Библиотека моделей (E2) | `GET /api/models` (страница), `GET /api/models/{id}`, `DELETE /api/models/{id}`; upload — `POST /api/files/upload` (уже есть, но **исключён из OpenAPI** — Swashbuckle не моделирует `[FromForm] IFormFile`) | ✅ сделано в 3c.2 (`ModelsApiController`, ADR 0013: owner-check в SQL, чистые DTO, idempotent delete); старые `/api/files/**` не тронуты |
| 3D-вьюер модели (**новая функция**, не перенос) | `GET /api/files/{id}/preview` (свежий presigned GET) | ⏳ сделать вместе со вьюером (3c) |
| Paint (ADR 0010, Фаза 6.5) | `POST /api/files/{id}/textures` (версии текстур), `GET /api/files/{id}/textures` | ⏳ не в Фазе 3 |

### 11.4 3D-вьюер — новая функция

В текущем Razor-UI «превью» карточек — это SVG-заглушки (`<img class=asset-thumb>`), т.к. монолит всегда создаёт thumbnail; Three.js-ветка в `home-dashboard.js` для загруженных файлов **не выполняется**. Проверено (шаг 3a): `GLTFLoader` грузит пользовательский GLB напрямую из S3 через presigned GET из оригина Gateway — 2 меша, UV на месте, рендерится. Реальный 3D-вьюер (Three.js / `@react-three/fiber`) добавляется в `frontend/` как новая функция при переносе (3c), оценка отдельно.

### 11.5 Состояние SPA (после шага 3c.1)

`frontend/`: React 19 + Vite 7 + TS strict, ESLint 9 + Prettier, Vitest (jsdom) + Playwright (E2E), `openapi-fetch` + сгенерированные типы (`npm run gen:api` из OpenAPI монолита, `Swashbuckle 7.2.0`, только `/api/**`). Dockerfile multi-stage → nginx (SPA-fallback, immutable-кэш `/assets/`). Сервисы compose: `frontend` (nginx) и `frontend-dev` (Vite HMR, профиль `dev`, `make up-dev`). Маршруты Gateway: `/api/**` → монолит, `/assets/**`, `/spa/**` → frontend, остальное → монолит (ADR 0011). (с шага 3b.0) До reverse proxy в Gateway работает `OriginCheckMiddleware`: мутации `/api/**` без `Origin`/`Referer` совпадающего с публичным origin Gateway отклоняются `403` ProblemDetails (ADR 0011 §6).

(с шага 3c.1) Экраны: `/spa/login` и `/spa/register` (JSON-эндпоинты `AuthApiController`), защищённый `/spa/library`, `/spa/` — редирект по результату `GET /api/me`. Состояние авторизации — TanStack Query (`useMe()`, `queryKey ['me']`), маршруты — React Router (`basename="/spa"`), ошибки — из ProblemDetails (`detail` + полевые `errors`). Тесты: Vitest (unit, `MemoryRouter`, моки `openapi-fetch`) и Playwright (E2E `e2e/auth.spec.ts` + `e2e/library.spec.ts` + общие хелперы `e2e/helpers.ts`, базовый URL — `http://localhost:{WEB_PORT}`, т.е. через Gateway; `npm run test:e2e`, `WEB_PORT=<порт> npx playwright test`, изолированный стенд — `make e2e`).

(с шага 3c.2) `/spa/library` — библиотека моделей: список от `GET /api/models` (TanStack Query, типизированный клиент `src/api/models.ts` из OpenAPI), presigned-превью (при истёкшем URL — один повтор запроса списка на страницу, дальше фолбэк), пагинация (стрелки + «Стр. X из Y»), удаление с inline-подтверждением (ошибка — `role="alert"` из ProblemDetails). Бэкенд: `ModelsApiController` (`/api/models`, ADR 0013) — owner-check в SQL (`id = @id AND user_id = @userId`, чужой `id` — `404`), DTO без внутренних хостов/S3-ключей/данных владельца, `DELETE` — сначала S3-объекты (оригинал + thumbnail), потом запись в БД, повторный `DELETE` — `404`. Тесты: 7 unit-тестов библиотеки (Vitest), E2E `e2e/library.spec.ts` (список, whitelist DTO + отрицательные проверки, IDOR 404, удаление с проверкой исчезновения S3-объектов и идемпотентности, пагинация на 21 модели, `pageSize=1000` → 400) — `make e2e` 10/10 дважды подряд.

(с шага 3c.3) `/spa/models/{id}` — 3D-вьюер (Three.js 0.187 + @react-three/fiber + drei, ленивый чанк ~1 МБ, three.js не грузится на login/library). Данные — `GET /api/models/{id}` (чужая/несуществующая → «Модель не найдена»). GLB: браузер `fetch`-ит presigned URL (progress), `GLTFLoader.parse` с доверенным `LoadingManager` (`setURLModifier` пропускать только `blob:`/`data:` — внешние URI внутри недоверенного GLB блокируются, ADR 0014); http/сеть-ошибка → один повтор со свежим presigned URL (новый `GET /api/models/{id}`), abort при уходе со страницы не считается ошибкой. Сцена: hemisphere+directional свет, drei `Grid` (без HDR/CDN), OrbitControls + «Сбросить камеру», камера по bounding box. Панель: вершины/треугольники/меши/материалы/текстуры/размеры/UV (чистый модуль `model-info.ts`). Потеря WebGL-контекста → оверлей с «Перезагрузить сцену»; нет WebGL → уведомление. При размонтировании сцены GPU-ресурсы освобождаются (`disposeSceneObject`, E2E проверяет счётчик geometries). Не-GLB (.stl/.obj/.step/.stp) — уведомление «Просмотр 3D недоступен» + ссылка «Скачать» (canvas не создаётся). Отдельного лимита вьюера нет (максимум — upload монолита, 500 МБ, TD-13; крупный файл ~51 МБ проверен тестом). Сжатые форматы (Draco/Meshopt/KTX2) — локальные декодеры, см. абзац шага 3c.5 ниже. S3-CORS расширен на все origins SPA (8080/18080/5173/18090 × localhost/127.0.0.1) — `S3_CORS_ORIGINS`. Тесты: 64 unit-теста вьюера (Vitest: model-info, glb-json, decoder-requirements, decoder-assets, glb-loader (включая ~50 МБ GLB, блокировку внешних URI и decoder-aware загрузку), scene-dispose, ViewerPage) + E2E `e2e/viewer.spec.ts` (5 сценариев: рендер + инфо-панель, отсутствие утечки GPU-ресурсов при перемонтировании, битый GLB, чужая модель → 404, .stl → уведомление) и `e2e/compressed-glb.spec.ts` (5 сценариев, шаг 3c.5) — `make e2e` 28/28. Тестовые GLB генерируются в памяти (`src/test/glbfactory.ts`), бинарных фикстур в репозитории нет. Headless Chromium: WebGL2 из коробки (SwiftShader), дополнительные флаги не понадобились.

(с шага 3c.4) `/spa/library` — временный экран загрузки (ADR 0015, заменится presigned-флоу в Фазе 5): панель `UploadPanel` (кнопка «Выбрать файлы (GLB)» + drag&drop; `input[type=file]` скрыт визуально, но фокусируемый с клавиатуры), очередь до 2 одновременных загрузок (`UploadQueue`), прогресс — XHR `upload.onprogress` (`upload-client.ts`, `fetch` не умеет progress), у каждого файла — строка со статусом/прогрессом/«Отменить»/«Повторить». Клиентская валидация **до сети** (`validate-upload.ts`): расширение по `allowedUploadExtensions` из `GET /api/config` (публичный эндпоинт, `ConfigApiController`; список SPA — `[".glb"]`), размер ≤ `maxUploadBytes`, не пустой файл — нарушитель не отправляется (E2E проверяет отсутствие запроса). Обработка ответов: 200/201 → «Готово» + invalidation списка моделей; 400 → `detail` сервера (без «Повторить»); 401 → редирект `/spa/login`; 413 (JSON монолита или «голый» Gateway) → «превышен лимит»; 429/5xx/сеть → «Повторить». Сервер: GLB magic/версия/длина — `400 ProblemDetails` до S3/БД; лимит — единая `MAX_UPLOAD_BYTES` (Gateway + монолит, body-уровень + приложение, `413 ProblemDetails` `File too large`). Отмена: клиент abort'ит XHR, сервер видит разрыв до/вместо записи — ни записи в БД, ни объекта в S3 не остаётся (проверено E2E: отмена 22 MiB на троттлинге ~1.5 MiB/s). Имена файлов — только текст (без `dangerouslySetInnerHTML`), статусы — `aria-live="polite"`. Тесты: 41 unit-тест (upload-client, upload-queue, validate-upload, UploadPanel) + E2E `e2e/upload.spec.ts` (6 сценариев, включая отмену и 401) — `make e2e` 23/23.

(с шага 3c.5, ADR 0014 §2) 3D-вьюер декодирует сжатые GLB — Draco, Meshopt, KTX2/BasisU — **локальными** копиями декодеров three r187 (CDN нигде не используется): `scripts/sync-decoders.mjs` (hooks `predev`/`prebuild`) копирует `draco/gltf/*` и `basis/*` из `node_modules/three` в `public/assets/decoders/three-0.187.0/` (gitignored; версия three в пути — cache-busting) и пишет `src/generated/decoder-version.ts` (коммитится). nginx отдаёт `/assets/decoders/**` с immutable-кэшем, Gateway маршрутизирует `/assets/{**}` на frontend; dev-сервер Vite отдаёт те же пути. Доверенный `LoadingManager` теперь разрешает, кроме `blob:`/`data:`, только префикс `/assets/decoders/three-<версия>/`. Ленивая загрузка: перед парсингом вьюер читает JSON-чанк GLB (`glb-json.ts`: magic, версия, длина, chunk-типы, JSON) и только при `KHR_draco_mesh_compression` / `EXT_meshopt_compression` / `KHR_texture_basisu` динамически импортирует чанк `glb-decoders.ts` (обычный GLB его не получает). Draco — `DRACOLoader` с `setDecoderPath({js, wasm})` на glTF-сборку (объектная форма → `dep_js = null`, без ~700 КБ JS-fallback), `preload()` + `dispose()`; Meshopt — `meshopt_decoder.module.js` (wasm inline base64, Blob-URL воркеры, в r187 без `dispose` — TD-29); KTX2 — `KTX2Loader` + `detectSupport()` через одноразовый WebGL-контекст (сразу `loseContext()`). `extensionsRequired` с расширением вне `SUPPORTED_GLTF_EXTENSIONS` (сверено со списком `GLTFLoader` r187) → отклонение до парсинга с именем расширения (`kind: 'unsupported-extension'`); сбой декодера → `kind: 'compression'`; таймаут фазы декодирования `DECODE_TIMEOUT_MS = 60 с` → `kind: 'decode-timeout'`; при таймауте/отмене декодеры диспозятся. Диагностика: `scripts/inspect-glb.mjs` (`npm run inspect:glb <файл>`, без зависимостей: magic/версия/длина/чанки, расширения, вершины/треугольники, флаги draco/meshopt/ktx2). Тесты: unit (glb-json 10, decoder-requirements 11, decoder-assets 3, glb-loader +decoder-aware, ViewerPage +новые сообщения) + E2E `e2e/compressed-glb.spec.ts` (Draco: рендер 8 вершин/12 треугольников + локальные запросы декодера; Meshopt и Meshopt+quant: 24/12; утечка GPU-ресурсов при перемонтировании Draco-сцены; неподдерживаемое расширение → имя в сообщении; в каждом — «внешних запросов нет»: только origin SPA + presigned S3). Фикстуры генерируются в памяти (`src/test/gltf-fixture.ts`: `@gltf-transform` + `draco3dgltf` + `meshoptimizer`), бинарных файлов в репозитории нет. TD-26 закрыт.

(с шага 3c.1) Origin-проверка Gateway усилена: сравнение разбором URL (`scheme + host + порт`), не строковым префиксом — `Referer: http://localhost:8080.evil.com` → `403`, `https://example.com:443` == `https://example.com`, литерал `Origin: null` → `403`; найден и исправлен баг: env `PUBLIC_ORIGIN` читался как `PublicOrigin` (case-sensitive lookup в .NET 10) и молча игнорировался — регрессионный тест добавлен. Dev-профиль (`make up-dev`) через `infra/compose.dev.yml` добавляет в `PUBLIC_ORIGIN` origin Vite-сервера `http://localhost:5173` (браузер ходит в Vite, `/api` проксируется в Gateway); в production-стек этот origin не попадает (проверено: `make up` + `Origin: http://localhost:5173` → `403`).

(шаг H, ADR 0016) TLS-контур **Caddy** (`caddy:2.11.9-alpine`, тег закреплён): `infra/compose.https.yml` (профиль `https`, `make up-https`/`make down-https`) + `infra/caddy/entrypoint.sh` генерирует Caddyfile из env. Наружу публикуются **только** порты Caddy на `${BIND_ADDR}` (дефолт `127.0.0.1`): сайт `:443` → gateway:8080, S3 `:9443` → storage:9000 (Host/path сохранены — SigV4-подписи не ломаются); Gateway и S3 остаются loopback-only. Режимы `TLS_MODE`: `lan` (дефолт) — `tls internal`, **без HSTS**; `prod` — Let's Encrypt (`ACME_EMAIL`), HSTS, сайт и S3 на `:443` (SNI-роутинг). Корневой сертификат стабилен между пересозданиями контейнера (том `caddydata`), установка на клиентах — README. Сеть `app-network` закреплена за `172.28.0.0/16` (ipam в `infra/compose.yml`), Caddy — за фиксированным IP `172.28.0.10`; Gateway получает `KNOWN_PROXIES: 172.28.0.10` (точный IP, не подсеть — хост через bridge-адрес `172.28.0.1` не может подделывать ключ rate limiting; проверено live: поддельный XFF от хоста игнорируется). Найденные и исправленные в шаге дефекты Gateway: (1) Kestrel на .NET 10 представляет IPv4-пиров как IPv4-mapped IPv6 (`::ffff:172.28.0.10`) — точное сравнение `IPAddress` не считало их равными, и `KNOWN_PROXIES` молча не работал; `TrustedProxyClientKeyResolver` теперь канонизирует адреса (`MapToIPv4`) — 4 регрессионных теста; (2) дефолтный clock `SlidingWindowCounter` брал `Environment.TickCount64` (мс) как ticks (100 нс): окно «60 с» было ~7 дней, на хостах с меньшим аптаймом бакет залипал в 429 до рестарта; исправлено (`× TimeSpan.TicksPerMillisecond`) + тест с реальными часами. E2E: `make e2e-https` — одноразовый стенд, полный прогон через Caddy + `e2e/https-viewer.spec.ts` (проскипится в plain `make e2e`); доверие CA без установки в хост: Chromium — SPKI-список (Caddy предъявляет [leaf, intermediate], в список идёт intermediate), Node — `NODE_EXTRA_CA_CERTS`. Результаты: `make e2e-https` 30/30, `make e2e` 29 passed + 1 skipped, Gateway-тесты 54/54.

(с шага 4.0) Сеть и IP Caddy параметризованы: `app-network` — `${APP_NETWORK_SUBNET}` (дефолт `172.28.0.0/16`), Caddy и `KNOWN_PROXIES` Gateway — `${APP_NETWORK_CADDY_IP}` (дефолт `172.28.0.10`, `infra/compose.https.yml`). Одноразовые E2E-стенды (`make e2e` / `make e2e-https`) поднимаются на отдельных /16 (`172.29.0.0/16` / `172.30.0.0/16`, Caddy `172.30.0.10`), поэтому работают **параллельно** с основным стеком без `make down` (ранее Docker отказывался создавать их сеть: «Pool overlaps with other one on this address space»).

(с шага 3c.1a) Rate limiting входа на Gateway (`AuthRateLimitMiddleware` + `SlidingWindowCounter`, ADR 0011 §6.2): `POST /api/auth/login` и `POST /api/auth/register` — скользящее окно, по умолчанию 10 запросов на 60 с на клиента, превышение → `429` ProblemDetails + `Retry-After`. Конфиг: env `RATE_LIMIT_REQUESTS_PER_MINUTE`, `RATE_LIMIT_WINDOW_SECONDS`, `KNOWN_PROXIES` (IP), `KNOWN_NETWORKS` (CIDR) — по умолчанию 10/60 и пустые списки; `X-Forwarded-For` учитывается только если socket peer — доверенный прокси. Middleware стоит до OriginCheck (запросы с чужим Origin тоже расходуют лимит). Тесты: Gateway-тесты (429 + `Retry-After`, независимость ключей, другие маршруты не ограничиваются, XFF-логика, fail-fast на невалидном `KNOWN_*`) + живой прогон (`make up`: 10×401 + 429; `RATE_LIMIT_REQUESTS_PER_MINUTE=100`: 11 запросов без 429; E2E 4/4 с дефолтным лимитом). Dev-профиль: Vite-контейнер работает под `UID:GID` хоста, `node_modules` — в именованном томе `vite-node-modules` (one-shot `vite-node-modules-init` делает `chown`), `HOME=/tmp` — в `frontend/` нет root-файлов (проверено: `make up-dev`, `make down`, `find frontend -user root` → 0).

(с шага 3d.1) Корень сайта `/` больше не отдаёт Razor-страницу монолита: Gateway-`RootRedirectMiddleware` отвечает на точный `/` для `GET`/`HEAD` **302** с **относительным** `Location: /spa/` (без собственного абсолютного URL — браузер/Caddy резолвят его относительно текущего origin, поэтому нестандартный https-порт за Caddy сохраняется, ADR 0016). `POST /` (и прочие небезопасные методы) редиректу не подлежат и уходят на монолит (корень — страница, не API). Middleware зарегистрирован в `Program.cs` после `OriginCheckMiddleware` и **до** любого `Map*` (health + reverse proxy), чтобы сработать до catch-all-проброса `/` на Razor-корень. Браузер после 302 попадает в SPA, где корень `/spa/` маршрутизируется по `GET /api/me`: гость (401) → `/spa/login`, авторизованный → `/spa/library`. Из SPA удалена заглушка «Проверить /api» (компонент `ApiCheck` + тест + CSS + импорт из `LibraryPage`); эндпоинт `/api/health` **сохранён**. Навигация вьюер↔библиотека — клиентская (React Router pushState, без полной перезагрузки; E2E проверяет маркером на `window`). Тесты: Gateway-тесты 58/58 (GET/HEAD → 302 + относительный `Location`, `POST /` → монолит, `/spa/` → frontend без редиректа; хелпер `CreateNoRedirectClient`, т.к. дефолтный клиент `WebApplicationFactory` авто-follow-ит 302) + E2E `e2e/root-redirect.spec.ts` (`GET /` → гость на `/spa/login`) + `e2e/https-viewer.spec.ts` («root redirect preserves the https origin and non-standard port», проскипится вне https-стенда) + `e2e/viewer.spec.ts` («library ↔ viewer navigation is client-side»). `make e2e` 31 passed + 2 skipped, `make e2e-https` 33 passed. Headless-скриншоты через HTTPS-стенд (Caddy, внутренний CA): `docs/screenshots/3d1-{login,library,viewer}.png` (1280×800) и `3d1-{login,library,viewer}-mobile.png` (390×844); вьюер — со сжатой (Draco) моделью из генератора.

**Экраны Razor не переносились и не удалялись** (3d.2 — только по явной команде).

Скриншот: `docs/screenshots/step3a-spa-stub.png`.

## 12. Смоук-сьюит «после зачистки» (шаг 3d.0)

Набор проверок, который должен оставаться зелёным **после** удаления Razor/`wwwroot` (шаг 3d.2). Это «список того, что должно работать», привязанный к конкретному способу проверки. Сценарии, которые уходят вместе с Razor, вынесены в конец раздела (они из этого сьюита выпадают).

**Как прогонять (минимальный набор):**

```bash
make up                 # основной стек; контейнеры healthy
make check-prod         # production-профиль: наружу только Caddy, нет dev/localhost-origin
make e2e                # Playwright через Gateway (http)
make e2e-https          # Playwright через Caddy (https, внутренний CA) — ОБЯЗАТЕЛЬНО в сьюите
cd frontend && npm ci && npm run lint && npm test && npm run build
docker run --rm -v "$PWD:/work" -w /work/legacy/monolith mcr.microsoft.com/dotnet/sdk:8.0 dotnet build   # монолит
make test               # Gateway-тесты (dotnet test, .NET 10)
```

### 12.1 Сценарий → как проверяется

| # | Сценарий | Как проверяется |
|---|---|---|
| 1 | Стек поднимается, контейнеры healthy, `GET /health/live` и `/health/ready` → 200 | `make up`; E2E ходит в `/health/*` через Gateway; `make check-prod` (конфиг) |
| 2 | Регистрация нового пользователя; дубликат → 409 | E2E `e2e/auth.spec.ts` (`make e2e`, `make e2e-https`) |
| 3 | Логин: неверный пароль → 401; верный → httpOnly-cookie `jwt` | E2E `e2e/auth.spec.ts` |
| 4 | `GET /api/me` без cookie → 401 JSON; с cookie → профиль | E2E `e2e/auth.spec.ts`; ручной `curl` |
| 5 | Библиотека: список только своих моделей, пагинация, пустое состояние | E2E `e2e/library.spec.ts` |
| 6 | Удаление модели: своя → 200 (исчезает из S3 и БД); чужая → 404 | E2E `e2e/library.spec.ts` (IDOR, идемпотентность) |
| 7 | Загрузка: валидный `.glb` появляется в списке; чужое расширение → 400 | E2E `e2e/upload.spec.ts` |
| 8 | Загрузка сверх `MAX_UPLOAD_BYTES` → 413 | E2E `e2e/upload.spec.ts` (через `E2E_MODELS_URL`) |
| 9 | 3D-вьюер: GLB рендерится, панель с вершинами/треугольниками | E2E `e2e/viewer.spec.ts` |
| 10 | Сжатые GLB (Draco/Meshopt) декодируются локальными декодерами, без CDN | E2E `e2e/compressed-glb.spec.ts` |
| 11 | Сжатый GLB + presigned через **HTTPS/Caddy**; декодеры с origin-сайта `/assets/decoders/**` | E2E `e2e/https-viewer.spec.ts` (`make e2e-https`) |
| 12 | Origin/CSRF: мутация `/api/**` с чужим/отсутствующим Origin → 403; `text/plain` → 415 | Gateway-тесты (`Gateway.Tests.cs`); ручной `curl` |
| 13 | Rate limiting входа (XFF-доверие, истечение окна) | Gateway-тесты; живой прогон `make up` |
| 14 | Production-стек: наружу только Caddy на `BIND_ADDR`, нет порта монолита, нет dev/localhost-origin | `make check-prod` (`infra/check-prod-stack.sh`) |
| 15 | Корень `/` → 302 → `/spa/` (относительный `Location`), origin сохраняется через Caddy (https, нестандартный порт) | Gateway-тесты + E2E `e2e/root-redirect.spec.ts` (гость → `/spa/login`) и `e2e/https-viewer.spec.ts` (origin/порт через https, шаг 3d.1) |
| 16 | SPA-навигация без полной перезагрузки (библиотека ↔ вьюер, выход) | E2E `e2e/spa-nav.spec.ts` (шаг 3d.1) |
| 17 | `/api/health` остаётся после удаления «Проверить /api» | E2E (health-хелпер); ручной `curl` |
| 18 | Скриншоты: login, library, viewer (сжатая модель), mobile 390 px | `docs/screenshots/` (шаг 3d.1) |

### 12.2 Сценарии, которые уходят вместе с Razor (и почему)

Эти пункты из ручного чек-листа (§10) и baseline (§8) **перестают существовать** после удаления Razor (3d.2) — у них нет соответствия в SPA, либо они заменяются SPA-поведением.

| Сценарий (было) | Станет / почему уходит |
|---|---|
| `GET /` → 200 Razor-страница входа (форма + Three.js демо-фон) | `GET /` → **302 → `/spa/`** → SPA-логин (шаг 3d.1). Three.js-фон был декорацией Razor; в SPA логин без декоративного вьюера — функциональности не теряется |
| `GET /Home/Index` (Razor-дашборд: SVG-превью-карточки, кнопки-заглушки «Живопись»/«Заказ») | SPA `/spa/library`: реальные presigned-превью + 3D-вьюер (3c). Кнопки-заглушки были no-op (нет бэкенда) — переносить нечего |
| `GET /Home/Index` / `GET /api/files` без JWT → серверный 401/редирект на Razor-аутентификацию | SPA обрабатывает незалогиненное состояние **на клиенте** (`IndexRedirect` → `/spa/login`, `ProtectedRoute`). Серверного Razor-редиректа больше нет |
| Razor-формы регистрации/входа (E1: `GET /Account/Register`, `GET /Account/Auth`) | SPA `/spa/register` и `/spa/login` (те же JSON-эндпоинты `AuthApiController`). Экраны Razor дублируют SPA и удаляются |
| Декор Razor-аута: «Забыли пароль?», кнопки Google/GitHub/Discord | Удаляются: в Razor были декоративными (без бэкенда/интеграций), функциональности не было — сохранять нечего |
| Пункт чек-листа «(3b.0) Razor-формы работают» | Пункт исчезает: Razor-UI после 3d.2 отсутствует |
| Baseline #15: SVG-заглушки превью в Razor-дашборде | Заменено реальными presigned-превью/3D-вьюером в SPA (3c) |

**Примечание:** JSON-эндпоинты, которые использовали Razor-экраны (`/api/auth/*`, `/api/models`, `/api/files`, `/api/health`, `/api/me`, `/api/config`), **не удаляются** — ими пользуется SPA. Удаляются только Razor-`Views`, MVC-контроллеры-обёртки над ними (`AccountController`, `HomeController`) и статика `wwwroot/` (см. §11.2).

## 13. Удаление Razor — монолит API-only (шаг 3d.2, 2026-11-25, ADR 0017)

Фактическое состояние после 3d.2 (baseline §3/§6/§11.2 выше — исторический).

### 13.1 Что удалено (80 файлов в git)

- `Views/` — 6 файлов (Razor-шаблоны: `Account/Auth`, `Home/Index`, `_AuthLayout`, `_HomeLayout`, `_HomeLayout.css`, `_ViewImports`).
- `wwwroot/` — 72 файла (CSS/JS, Bootstrap 5, jQuery + validation, three.js 0.161, `models/auth-object.glb` 3.7M, favicon). Всего 15M.
- `Controllers/AccountController.cs`, `Controllers/HomeController.cs` — MVC-обёртки над `IAccountService`/`IFileStorageService` для Razor-форм; SPA использует `AuthApiController` и `/api/models`.

### 13.2 Что сохранено (использует SPA)

- JSON-контроллеры: `AuthApiController`, `ModelsApiController`, `UserFilesController`, `ConfigApiController`, `ApiStatusController` (`/api/health`).
- `Services/`: `AccountService`, `JwtService`, `FileStorageService`, `ThumbnailService`, `AuthCookie`.
- `data/AppDbContext.cs` + миграции EF Core, `Program.cs`-пайплайн (middleware 3b.0/3c.4, JWT, multipart-лимиты).
- Мёртвый, но не Razor-only код **не удалён**, зафиксирован в `TECH_DEBT.md`: `AccountService.DeleteAccountAsync`, `FileUploadViewModel`, `AccountService._fileStorageService` (TD-7), `System.Reactive` (TD-10).

### 13.3 `Program.cs`: ключевое изменение

`AddControllersWithViews()` → `AddControllers()`; удалены `UseStaticFiles`, `UseExceptionHandler("/Home/Error")` (action не существовал, TD-5), конвенционный `MapControllerRoute`. **Добавлен `app.MapControllers()`** — без него после удаления `MapControllerRoute` весь `/api/**` отдавал 404 (атрибут-роутинг `[ApiController]` требует `MapControllers()`; в оригинале их маппил `MapControllerRoute`). Живой прогон подтвердил: после добавления `GET /api/health` → 200.

### 13.4 Маршрутизация Gateway (без catch-all)

| Путь | Метод | Действие |
|---|---|---|
| `/api/**` | все | → монолит |
| `/spa/**`, `/assets/**` | GET/HEAD | → frontend (nginx) |
| `/` | GET/HEAD | `302 /spa/` (относительный `Location`) |
| `/Home/**`, `/Account/**` | GET/HEAD | `302 /spa/` (относительный `Location`) |
| `/Home/**`, `/Account/**` | иные методы | `404` |
| остальное | — | `404` (JSON problem, `MapFallback`) |

Новый `LegacyRazorRedirectMiddleware` (GET/HEAD `/Home/**`, `/Account/**` → 302 `/spa/`), match по префиксу точно или с `/` (lookalike `/Homepage` → 404). Удалён catch-all-маршрут монолита.

### 13.5 Замеры и валидация

| Метрика | До | После |
|---|---|---|
| Файлов в git (`legacy/monolith`) | 122 | 42 (−80) |
| Диск без `obj`/`bin` | 15M | 272K |
| Docker-образ монолита | 360MB | 340MB |
| Чистая сборка (no-cache) | 35.6s | 25.6s |
| Предупреждений (уник.) | 7 | 7 (новых нет) |

Валидация (всё зелёное): `make test` (сборка монолита + 60 Gateway-тестов), `make up` (health 200, маршрутизация проверена живым), `make check-prod` (PASS), `make e2e` (31 passed), `make e2e-https` (33 passed, включая редирект с сохранением origin/порта через Caddy).

## 14. Гигиена и подготовка к Фазе 4 (шаг 4.0, 2026-11-26)

### 14.1 Whitelist загрузок — из конфигурации, единый источник

Whitelist расширений загрузки теперь задаётся переменной `ALLOWED_UPLOAD_EXTENSIONS` (дефолт `.glb`, в `infra/env/.env.example`). Единый источник — `UploadOptions.AllowedExtensions`: его связывает `Program.cs` (`ParseAllowedExtensions`: нормализация — точка/регистр/дубли), из него читает **и** серверная валидация (`FileStorageService`), **и** публичный `/api/config` (`ConfigApiController`). SPA и сервер не могут расходятся: SPA принимает ровно то, что примет сервер. Исторический хардкод (`{.stl,.obj,.step,.stp,.glb}` в `FileStorageService.AllowedExtensions` и `SpaUploadExtensions = [".glb"]` в `ConfigApiController`) удалён. Сервер отклоняет чужое расширение `400` с сообщением `Поддерживаются только файлы: <список>.` **До** проверки GLB-заголовка и записи в S3/БД. Дефолт `.glb` сужает whitelist до вьюера SPA (ADR 0015).

### 14.2 Мёртвый код (TD-7, TD-10)

Удалено: поле `AccountService._fileStorageService` (не инициализировано, не использовано — CS8618/CS0169), метод `AccountService.DeleteAccountAsync(FileUploadViewModel)`, `Models/ViewModels/FileUploadViewModel.cs`, зависимость `System.Reactive` (6.0.1) из `LoginAndReg.csproj`. Подтверждено поиском по репозиторию (ссылок нет) и сборкой. Предупреждения сборки: 7 → 5 (остальные — pre-existing CS8618 в `RegistrationViewModel`/`LoginViewModel` и CS0618 в `AccountService`).

### 14.3 Gateway `/health/ready` — строгий прогон

`UpstreamHealthCheck` пробирует монолит по `GET /api/health` (не корню `/`) и считает upstream готовым **только** при `HTTP 200`: 404/5xx → `503` (`Upstream /api/health returned <status>.`), недоступность (connection error/timeout) → `503` (`Upstream is not reachable.`). URL строится через `GetLeftPart(UriPartial.Path).TrimEnd('/') + "/api/health"` (без двойного слеша). Это закрыло слепое пятно 3d.2: старый прогон корня `/` трактовал любой статус <500 (включая 404) как «достигнуто», маскируя то, что весь `/api/**` отдавал 404. `/health/live` не тронут (только сам Gateway). Тесты: расширен `StubUpstream.SetStatus(path, status)` + `Health_ready_returns_503_when_api_health_returns_404`; Gateway-тесты 62/62.

### 14.4 E2E/HTTPS-стенды параллельно основному стеку

Сеть `app-network` и IP Caddy параметризованы: `APP_NETWORK_SUBNET` (дефолт `172.28.0.0/16`) и `APP_NETWORK_CADDY_IP` (дефолт `172.28.0.10`, идёт и в `KNOWN_PROXIES` Gateway). Makefile поднимает одноразовые стенды на отдельных /16: `e2e` — `172.29.0.0/16`, `e2e-https` — `172.30.0.0/16` (Caddy `172.30.0.10`). Основной стек и любой E2E-стенд живут одновременно — `make down` перед `make e2e`/`make e2e-https` больше не нужен (ранее: «Pool overlaps with other one on this address space»). E2E-тест `e2e/viewer.spec.ts`: сценарий «non-GLB показывает уведомление» заменён на «server-side отказ `.stl` → 400» (через upload недостижимо, §14.1).

### 14.5 Валидация

Всё зелёное: `make test` (сборка монолита, 5 предупреждений pre-existing; Gateway 62/62), `make up` (`/health/live` 200, `/health/ready` 200, `/api/health` 200, `/api/config` `allowedUploadExtensions: [".glb"]`), живой smoke: `.stl`/`.step` → 400 `Поддерживаются только файлы: .glb.`, валидный `.glb` → 200; `make e2e` при поднятом основном стеке (31 passed + 2 skipped, без pool overlap), `make e2e-https` при поднятом основном стеке (33 passed), `make check-prod` (PASS).

## 15. Auth Service (шаг 4.1, 2026-11-26, ADR 0018)

### 15.1 Сервис

`services/auth` — ASP.NET Core Web API (.NET 10, ADR 0012), ASP.NET Identity (PBKDF2, стандартный хэшер), EF Core + Npgsql (своя БД `auth` и свой пользователь `auth` в `auth-db`), Serilog, OpenAPI (Swashbuckle). `TreatWarningsAsErrors`.

Эндпоинты (контракты совместимы с монолитом, `AuthUserDto` + `id`):

| Маршрут | Статусы | Что делает |
|---|---|---|
| `POST /api/auth/register` | 201/400/409 | Регистрация; пароль ≥ 10 символов и не из списка из 100 распространённых (400 по полю `Password`); дубликат логина — 409 |
| `POST /api/auth/login` | 200/400/401 | JWT (RS256, 15 мин) в cookie `jwt` + opaque refresh в cookie `rt`; неверный логин ИЛИ пароль — один и тот же 401 `"Неверный логин или пароль"` |
| `POST /api/auth/logout` | 204 | Стирает cookie `jwt` и `rt` (идемпотентно, аноним-безопасно) |
| `GET /api/me` | 200/401 | Текущий пользователь (user id из `sub`); реализован `/api/me` — как у монолита и SPA (не `/api/auth/me`) |
| `GET /.well-known/jwks.json` | 200 | JWKS: RSA, `use: sig`, `alg: RS256`, `kid` = JWK Thumbprint (RFC 7638); current + previous ключи |
| `/health/live`, `/health/ready` | 200/503 | ready проверяет БД |

### 15.2 Ключи RS256

- PEM PKCS#8 (2048 бит), два файла: `Jwt:CurrentKeyFile` (обязателен) + `Jwt:PreviousKeyFile` (опционален) в named volume `auth-keys` (0600).
- **Development**: if-missing — генерация; one-shot `auth-keygen` (`command: ["keygen"]`, идемпотентный) создаёт оба ключа. **Production**: fail-fast **до старта HTTP** при отсутствии current-ключа (проверено).
- Ротация: оператор ставит новый ключ в `current.pem`, старый — в `previous.pem`; JWKS публикует оба, валидация — любым, подпись — только current.
- Identity токена: `AUTH_JWT_ISSUER`/`AUTH_JWT_AUDIENCE` (дефолты `3dpaint.auth`/`3dpaint`) — **независимы** от монолитных `JWT_ISSUER`/`JWT_AUDIENCE` (в `.env.example`).

### 15.3 Refresh-токены (4.1; с 4.2 — см. раздел 16)

Opaque-токен (32 байта, base64url), в БД — только SHA-256 хэш (таблица `RefreshTokens` — в миграции `InitialCreate`). Cookie `rt` (`HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/api/auth` — с 4.2; в 4.1 было `Lax`) выдаётся на логине. Ротация, детект повторного использования, lockout, cleanup — реализованы в **4.2** (раздел 16).

### 15.4 Компоновка

- `auth-db` (PostgreSQL 15, свой volume `auth-db-data`, пароль — `AUTH_DB_PASSWORD` из env) → one-shot `auth-initdb` (пользователь/БД) → one-shot `auth-migrate` (миграции + seed роли `User`) → `auth`. Сервис **не** мигрирует при старте (AGENTS.md §5).
- Auth **без опубликованных портов** ни в одном стеке (проверка `check-prod-stack.sh` §2b; ранее e2e-стенд открывал прямой порт `E2E_AUTH_PORT` — с 4.3b стенд ходит через Gateway). Gateway-маршруты `/api/auth/**` и `/api/me` → Auth — **4.3b** (§19).
- Compose: `auth-keygen`/`auth-migrate`/`auth` + `auth-db` + volume `auth-keys` (в `infra/compose.yml`).

### 15.5 Тесты (стратегия — ADR 0018 §4: compose-стенд, без Testcontainers)

`infra/compose.auth-test.yml` — одноразовый PostgreSQL (`auth-test-db`, volume, сеть `172.31.0.0/16`) + `dotnet/sdk:10.0`. `make test-auth`: build → `migrate` → `keygen` (оба ключа) → `dotnet test` → **всегда** `down -v` (после — ни контейнеров, ни сетей, ни volumes). 15 интеграционных тестов (register/login/me/logout/JWKS/подмена-подписи) — 15/15.

Найдено при отладке (.NET 10, ADR 0018 §6): `AddIdentity` ставит `DefaultAuthenticateScheme = "Identity.Application"` — стандартный auth-middleware аутентифицировал cookie-схемой Identity, а не `Bearer` (валидный JWT → 401). Фикс — явные `Default*Scheme = Bearer` после `AddIdentity`; регрессию держит `Me_WithValidToken_Returns200`.

### 15.6 Валидация

Всё зелёное: `make test-auth` (15/15), Release-сборка (0 предупреждений), `make up` (auth-цепочка up, health 200, портов наружу нет), живой smoke (register → login → me → JWKS → logout → 401), `gen:api`-совместимость (коды ответов 4 путей идентичны монолиту, `AuthUserDto` +`id`), production fail-fast без ключа, `make check-prod` (PASS), `make e2e` (31 passed + 2 skipped), `make e2e-https` (33 passed), секрет-скан диффа (чисто).

## 16. Refresh-ротация, lockout, SPA-обработчик 401 (шаг 4.2, 2026-11-26, ADR 0018 §8–10)

### 16.1 Исправления 4.1 (контракт register + cookie)

- `RegisterRequest`: `fullName` и `birthDate` теперь **обязательны** (как в монолите): `[Required]` + `[StringLength(100)]` / `[BirthDateRange]` (не в будущем, не ранее `1900-01-01`, русское сообщение). Открытый контракт `gen:api` не изменился (схема `RegisterRequest` идентична монолиту — проверено сравнением swagger'ов).
- Cookie-флаги собраны в одном месте — `Auth.Security.AuthCookies`: `jwt` = `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`; `rt` = `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/api/auth`. Атрибуты `Set-Cookie` проверяются тестами.

### 16.2 `POST /api/auth/refresh` (ротация + детект повторного использования)

- Токены живут **семействами** (`FamilyId`, GUID): login — семейство + первый токен, refresh — новый токен в том же семействе. Старый токен помечается **атомарно** (`ExecuteUpdateAsync` с условием `ReplacedAt IS NULL AND RevokedAt IS NULL AND ExpiresAt > now`; побеждает тот, у кого affected rows = 1) — из N параллельных refresh ровно один 200 (тест: 8 запросов).
- Реплей заменённого токена: внутри grace-окна (`RefreshToken:ReuseGracePeriodSeconds`, дефолт 60 с) — **дубликат** (401, семейство живо); вне окна — **кража** (всё семейство ревакуется, 401, warning с id семейства/пользователя, токен в лог не пишется).
- Все провалы — один 401 ProblemDetails `detail: "Сессия истекла. Войдите снова."`.
- Logout ревакует семейство на сервере (не только cookie).
- Миграция `20261126213344_AddReplacedAtAndFamilyIndex`: `RefreshTokens.ReplacedAt` + индекс `IX_RefreshTokens_FamilyId`.

### 16.3 Lockout

ASP.NET Identity: `Lockout:MaxFailedAttempts=5`, `Lockout:LockoutMinutes=15` (appsettings). Ответ при lockout — **тот же 401 с тем же телом**, что при неверном пароле (решение ADR 0018 §8: 429 отклонён, т.к. он раскрыл бы «аккаунт существует и заблокирован»). Тест: 5 неверных + 6-й с верным паролем — идентичные 401. Остаточный DoS-риск (заблокировать известный логин 5 запросами) принят: первая линия — Gateway IP rate limiting (4.3).

### 16.4 Фоновая очистка

`RefreshTokenCleanupWorker` (BackgroundService, `PeriodicTimer`): раз в час (`RefreshToken:CleanupIntervalHours`) удаляет мёртвые строки (`RevokedAt IS NOT NULL OR ExpiresAt < now`) пакетами по `RefreshToken:CleanupBatchSize` (дефолт 500) до пустого; заминированный внутри grace-окна токен остаётся до истечения `ExpiresAt`; каждый тик — свой DI scope, сбой тика не убивает воркер. Тест `Cleanup_RemovesOnlyDeadRows_InBatches` (пакетом по 1).

### 16.5 SPA: single-flight обработчик 401

`frontend/src/api/session.ts` (опция `fetch` openapi-fetch 0.17, `src/api/client.ts`): 401 на защищённом пути → один общий `POST /api/auth/refresh` на все параллельные 401 → при успехе исходный запрос повторяется ровно один раз (из `clone()`; повтор мимо обработчика — второй круг невозможен) → при провале — один редирект на `/spa/login` (latch; на `/spa/login` и `/spa/register` редирект пропущен — страницы сами шлют `/api/me`). `/api/auth/**` не перехватывается. Пока монолит не знает `/api/auth/refresh` (4.3), refresh отвечает non-2xx и поведение эквивалентно «401 → логин». Ограничения (access-токен живёт ≤ 15 мин без досрочного ревока) — ADR 0018 §10.

### 16.6 Валидация

`make test-auth` (29/29: +8 — ротация, дубликат vs кража, expired/unknown, logout-ревок, 8-way параллельный race, lockout-тело, batched cleanup), frontend: lint + 127 unit (15 файлов; +5 — `session.test.ts`) + build, `make e2e` (32 passed + 2 skipped; +1 — `e2e/session.spec.ts`: неавторизованный `/spa/library` → `/spa/login`, стабильность без цикла), `make e2e-https` (см. отчёт по шагу), `make check-prod`, секрет-скан диффа — чисто.

## 17. Монолит принимает RS256 от Auth; owner — строка (шаг 4.3a, 2026-11-27, ADR 0018 §11)

### 17.1 Что изменилось

- **JWT в монолите — две схемы.** Старые HS256-токены (`JWT_SECRET`) и токены
  Auth RS256 (JWKS с `http://auth:8080/.well-known/jwks.json`, issuer/audience
  из конфига Auth) валидируются в одном процессе; схема выбирается по `alg`
  JOSE-заголовка. Для обоих типов обязательны подпись, issuer, audience, срок;
  HS256-токены теперь несут `iss`/`aud` (`JWT_ISSUER`/`JWT_AUDIENCE`).
  `ClockSkew` — `JWT_CLOCK_SKEW_SECONDS` (дефолт 30 с).
- **JWKS:** ленивая загрузка, кэш в памяти, Auth недоступен → 401 (не 500) и
  старт/`/api/health` работают; неизвестный `kid` → повторный fetch не чаще
  раза в 30 с. Gateway токены **не проверяет** (TD-31; Фаза 5),
  `/.well-known/jwks.json` на Gateway **нет**.
- **Владелец файла — строка.** `"UserFiles".user_id`: `integer` → `text`
  (миграция `20261127001848_UserFilesUserIdToText`, данные `5` → `'5'`,
  FK на `"Users"` снят). RS256: владелец = `sub` (без запроса к БД); HS256:
  lookup login → id, как строка. `"Persons".user_id` — пока `integer` (4.3c).
- **Миграция — one-shot:** `dotnet LoginAndReg.dll migrate` + контейнер
  `monolith-migrate` (web ждёт его завершения; у `db` добавлен healthcheck).
  Веб-процесс мигрировать не может.
- **Поведение для пользователей не изменилось:** Gateway шлёт всё в монолит,
  логин/регистрация — монолит (HS256). Auth-токен при этом уже принимается
  монолитом (live: `/api/me`, `/api/models` с RS256-токеном через Gateway).
- **`gen:api` — два источника:** пути `/api/me` и `/api/auth/**` из OpenAPI
  Auth, остальное — из монолита (`frontend/scripts/gen-api.mjs`); в dev оба
  документа доступны по loopback-портам из `infra/compose.override.yml`
  (`127.0.0.1:18096` Auth, `127.0.0.1:18097` монолит; Gateway `/swagger` не
  маршрутизирует — 3d.2). `npm run gen:api:check` — сравнение с закоммиченным
  `schema.ts`. Diff схемы после 4.3a: +`/api/auth/refresh`, `AuthUserDto.id?`.
- **Тесты монолита:** `legacy/monolith/tests` (.NET 8, xUnit,
  `WebApplicationFactory<Program>`), стенд `infra/compose.monolith-test.yml`
  (Postgres + SeaweedFS, одноразовый). 22 теста: обе схемы, JWKS-сбои,
  троттлинг `kid`, owner/IDOR, миграция (scratch-БД). Запуск:
  `make test-monolith` (входит в `make test`).

### 17.2 Новые env-переменные

| Переменная | Дефолт | Где читается | Назначение |
|---|---|---|---|
| `JWT_CLOCK_SKEW_SECONDS` | 30 | монолит | ClockSkew обеих JWT-схем |
| `MONOLITH_JWKS_URL` | `http://auth:8080/.well-known/jwks.json` | монолит | Адрес JWKS Auth |
| `MONOLITH_JWKS_REQUIRE_HTTPS` | `false` | монолит | Требовать HTTPS для JWKS (fail-fast при неверной комбинации) |
| `MONOLITH_JWKS_REFRESH_THROTTLE_SECONDS` | 30 | монолит | Мин. пауза между повторными fetch JWKS |
| `AUTH_DEV_PORT` | 18096 | dev compose (override) | loopback-порт OpenAPI Auth для `gen:api` |
| `WEB_DEV_PORT` | 18097 | dev compose (override) | loopback-порт OpenAPI монолита для `gen:api` |

### 17.3 Валидация

`make test` (монолит: 0 предупреждений; интеграция 22/22; Gateway 62/62),
`make test-auth` (29/29), frontend: `gen:api` + `gen:api:check` + lint +
127 unit + build, `make e2e` (32 passed + 2 skipped), `make e2e-https`
(34 passed), `make check-prod` (PASS, включая «no ports published» для web/auth),
live-smoke через Gateway: register/login/me/upload/models (HS256),
`/api/me` + `/api/models` с RS256-токеном Auth, подделанный токен → 401,
legacy-`user_id` в БД — строки.

## 18. Auth: ключи пользователей — GUID (шаг 4.3a.1, 2026-11-27, ADR 0018 §11)

### 18.1 Что изменилось

Решение 4.3a использовать числовой `int` id Auth отклонено: числовая строка
могла совпасть с владельцем-легаси монолита (`sub='4'` vs файл
`user_id='4'`), а последовательный `int` — не стабильная идентичность
(`ARCHITECTURE.md` §4.2).

- `AuthUser : IdentityUser<Guid>`, `IdentityRole<Guid>`,
  `RefreshToken.UserId : Guid`; ключ генерируется приложением
  (`Guid.CreateVersion7()`), `sub` в JWT — каноническая строка GUID в
  нижнем регистре.
- В проде данных Auth нет: начальная миграция пересоздана с нуля
  (`20261127125229_InitialCreate`, ключи `uuid`) — без цепочки
  `int -> Guid`. Локальный dev: том `auth-db-data` пересоздан
  (локальные dev-аккаунты Auth потеряны — принято).
- Монолит без изменений в коде: owner и так читается из `sub` как строка;
  каноническая строка GUID никогда не равна числовому владельцу-легаси.
  Новый тест монолита: файл с `user_id='4'` невидим любому Auth
  RS256-пользователю с GUID-`sub` (список, GET, DELETE → пусто/404).
- Тесты RS256 монолита теперь используют GUID-`sub` (раньше — строка `'42'`).
- Фронтенд: `AuthUserDto.id` в `schema.ts` — `string | null` (было
  `number`); код, использующий `.id`, нет.
- Найден и исправлен latent-баг Auth (попал в 4.3a.1 из-за смены таймингов):
  в `RefreshTokenService.RotateAsync` повторное чтение строки после
  проигранного CAS возвращало **отслеживаемую** сущность EF Core со
  старым значением `ReplacedAt = NULL` (EF не обновляет значения
  отслеживаемых сущностей из результата запроса) — параллельные refresh-
  проигравшие классифицировались как «угон» и отзывали семейство вместе с
  токеном победителя. Фикс: `AsNoTracking()` на повторном чтении +
  защита в `ClassifyReplayAsync` (NULL `ReplacedAt` → Invalid, семейство
  не отзываться). Тест 8-путного race стабилен (3/3 изолированно,
  29/29 в `make test-auth`).

### 18.2 Валидация

`make test` (монолит 23/23, Gateway 62/62), `make test-auth` (29/29,
включая race), frontend: `gen:api` + `gen:api:check` + lint + 127 unit +
build, `make e2e` (32 passed + 2 skipped), `make e2e-https` (34 passed),
`make check-prod` (PASS).

## 19. Gateway маршрутизирует `/api/auth/**` и `/api/me` в Auth (шаг 4.3b, 2026-12-01, ADR 0011 §6.3, ADR 0018 §13)

### 19.1 Что изменилось

- **Маршруты Gateway** (`services/gateway/Program.cs`): новый кластер
  `Upstream:Auth` (обязателен при старте, fail-fast), `/api/auth/**` и
  точный `/api/me` → Auth (order 0), остальные `/api/**` → монолит
  (order 1); `/api/me*`-lookalike остаётся на монолите. Старый
  `AuthApiController` монолита снаружи недостижим (в коде до 4.3c).
- **Refresh-лимит** (`AuthRateLimitMiddleware`): `POST /api/auth/refresh`
  в том же слайдинг-окне, но со своим лимитом —
  `RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE` (дефолт **30**/60 с на
  клиента); login/register — по-прежнему 10/60 с.
- **Test-only короткий токен** (Auth): `JwtOptions.ExpirySeconds`
  (`Jwt__ExpirySeconds` / env `AUTH_JWT_EXPIRY_SECONDS`) — при > 0
  переопределяет `ExpiryMinutes`; в normal/production пус.
- **E2E-стенд** `infra/compose.e2e.yml` больше не публикует Auth (ранее
  `E2E_AUTH_PORT`, дефолт 18095) — только через Gateway; монолит
  публикуется для upload-limit-теста без Gateway (`E2E_WEB_PORT`).
- **`make e2e-short`**: одноразовый стенд `3dpaint-e2e-short`
  (`172.31.0.0/16`, порты 18092/19002/18890/18084, dev-порты
  18102/18103) с `AUTH_JWT_EXPIRY_SECONDS=5` и
  `JWT_CLOCK_SKEW_SECONDS=0`; гоняет только `short-token.spec.ts`
  (`playwright.short.config.ts`), основной прогон её игнорирует.
- **E2E**: `gateway-auth.spec.ts` (полный цикл через Gateway: register →
  library → upload → viewer → logout → `/api/me` 401 → login again; +
  lockout: 5 неверных паролей → идентичные 401 (кроме per-request
  `traceId`), верный пароль во время lockout → тот же 401);
  `session.spec.ts` (refresh без `rt` → 401 от Auth через Gateway, без
  петли редиректов); `auth.spec.ts` (дубликат логина — текст Auth
  «Логин уже занят»). IDOR с GUID-`sub` покрывался ещё в
  `library.spec.ts`.

### 19.2 Последствия для локальной среды

- Локальные dev-аккаунты монолита (34 в `"Users"`) через Gateway не
  логинятся (Auth их не знает; пароли не переносятся — решение 4.3).
- 24 файла в `"UserFiles"` с числовыми строковыми `user_id`
  (`'1'`…`'34'`) осиротели (GUID-`sub` никогда не совпадёт); в 4.3b не
  удалялись — чистка только в 4.3c с отдельным подтверждением.
- Rollback-проверен (живьём на теге `pre-auth-switch`): старый
  monolith-auth (HS256) снова работает через Gateway; после отката
  стенд снят.

### 19.3 Валидация

Gateway-тесты 72/72; `make e2e` 34 passed; `make e2e-short` 1 passed;
`make test` / `make test-auth` / `make e2e-https` / `make check-prod` —
см. отчёт шага 4.3b. Live-смоук через Gateway: register/login →
`Set-Cookie` `jwt` (`Path=/`, Lax) и `rt` (`Path=/api/auth`, Strict),
`/api/me` 200, legacy-аккаунт → 401, `/` и `/Account/Login` → 302
`/spa/`, `/swagger` → 404.

## 20. Монолит: legacy-auth-код удалён (шаг 4.3c.1, 2026-12-02, ADR 0018 §15)

### 20.1 Что изменилось

- **Удалено 14 файлов** (ADR 0018 §15): `AuthApiController`,
  `LoginRequest`/`RegisterRequest`/`AuthUserDto` (Models/Api),
  `LoginViewModel`/`RegistrationViewModel`, `AccountService`/`IAccountService`,
  `PasswordService`/`IPasswordService`, `JwtService`, `AuthCookie`,
  `JwtSchemes`, тест `LegacyTokenTests`.
- **`Program.cs`**: HS256-схема удалена — единственная JwtBearer-схема
  RS256/JWKS (ленивый JWKS по `kid`, 401-не-500, throttle 30 с — как в §18).
  JSON-401 отдаёт `OnChallenge`; кастомный 401-middleware и выбор схемы по
  JOSE `alg` удалены. `JwtOptions` — только `ClockSkewSeconds`.
- **`/api/me` удалён из монолита** (`ApiStatusController` — только
  `/api/health`); точный `/api/me` отдаёт Auth (маршрут Gateway, §19).
  OpenAPI монолита: только `/api/config`, `/api/files`, `/api/health`,
  `/api/models`, `/api/models/{id}` (схемы без auth-DTO).
- **`CurrentOwner`** — синхронный, только `sub` (фолбэк на mapped
  `NameIdentifier`); lookup «логин → `Users.id`» удалён, таблица `"Users"`
  кодом не читается.
- **`User`/`Person` заморожены** (комментарии FROZEN в `AppDbContext` и в
  сущностях): `DbSet`/сущности остались, т.к. `Migrations ModelSnapshot` их
  ссылает — их удаление автосгенерировало бы drop-миграцию, а 4.3c.1
  миграций не создаёт. Таблицы `"Users"`/`"Persons"` в БД **остаются**
  (drop — 4.3c.2, отдельная миграция + бэкап + подтверждение).
- **Конфиг:** `JWT_SECRET`/`JWT_ISSUER`/`JWT_AUDIENCE` удалены из
  `.env.example` и `compose.yml`; в монолите остались
  `JWT_CLOCK_SKEW_SECONDS` и `AUTH_JWKS_*`/`AUTH_JWT_*`.
  `check-prod-stack.sh` §2c: `make check-prod` падает, если
  `Jwt__Key`/`Jwt__Issuer`/`Jwt__Audience` вернутся в production-профиль
  монолита.
- **Тесты монолита:** `TestTokens` — только RS256; legacy-тест владельца
  удалён (RS256-sub/IDOR + невидимость legacy-числовых владельцев
  сохранены); `Rs256TokenTests`/`JwksUnavailableTests`/`JwksThrottleTests`
  пробы авторизации — на `/api/models` (вместо `/api/me`).
- **Rollback-тег:** `pre-auth-cleanup` (на `main` перед 4.3c.1).

### 20.2 Последствия

- Поведение системы **не изменилось**: маршруты Gateway те же (§19),
  SPA-контракт тот же. `gen:api`: состав merged-схемы не изменился
  (10 путей, 9 схем, DTO-тела идентичны — Auth-документ отдаёт auth-пути);
  в `schema.ts` переставились пути за монолитным документом (косметика).
- Локальные dev-аккаунты монолита (34 в `"Users"`) и 24 осиротевших файла с
  числовыми `user_id` **не тронуты** (данные; чистка — 4.3c.2).

### 20.3 Валидация

Сборка монолита (Docker .NET 8) и тестов — 0 ошибок; `make test` /
`make test-auth` / `make e2e` / `make e2e-short` / `make e2e-https` /
`make check-prod` — см. отчёт шага 4.3c.1. Live-смоук через Gateway:
register/login/`/api/me`/upload/models с Auth-токеном, 401-JSON на
защищённом эндпоинте без токена.

## 21. Подготовка к удалению Users/Persons (шаг 4.3c.2a, 2026-12-02, ADR 0018 §16)

### 21.1 Что изменилось

4.3c.2a — **только подготовка, read-only к живой БД/S3** (никаких записей
в живые данные):

- **Бэкап** обеих БД (`pg_dump -Fc`) в `~/backups/3dpaint/20261128-161732/`
  (вне репозитория, 700/600, `manifest.txt` с sha256). Restore проверен на
  временном Postgres: оба дампа восстанавливаются (exit 0), **числа строк
  всех таблиц совпадают** (монолит: `Users` 34, `Persons` 34,
  `UserFiles` 24; auth: `AspNetUsers` 3, `RefreshTokens` 6, …).
- **`.gitignore`**: добавлены `*.dump`, `*.sql`, `backups/` — бэкапы не
  попадают в репозиторий.
- **Инвентаризация сирот** (read-only; отчёт в бэкап-каталоге):
  `UserFiles` — 24 строки, **все** с не-GUID владельцем (0 строк с GUID);
  S3-сироты — 48 объектов (24 original + 24 thumbnail), 49 751 856 Б
  (47.4 MiB < порога 500 MiB); несвязанные с БД объекты — 3 (2 068 Б,
  тестовые остатки) — cleanup их не трогает.
- **Cleanup-инструмент**: `legacy/monolith/tools/orphan-cleanup.py`
  (dry-run по умолчанию; `--apply` только явно; только строки с не-GUID
  владельцем — guard и в SELECT, и в DELETE; до удаления — backup-копия
  каждого объекта со сверкой размера; size guard 500 MiB; идемпотентен;
  exit ≠ 0 при любой ошибке) + тестовый harness
  `test-orphan-cleanup.sh` (T1–T4 на одноразовом стенде монолита: dry-run
  ничего не меняет; guard останавливает; apply удаляет только сироты и не
  трогает GUID-владельца/несвязанные объекты; повтор — no-op). Скрипт —
  временный, живёт в `legacy/monolith/tools/` и исчезнет вместе с
  монолитом (ADR 0018 §16).
- **Миграция `20261128170914_DropUsersAndPersons`** создана (не
  применена к живой БД): `Up()` — drop `"Persons"`/`"Users"` (FK
  `UserFiles→Users` снят в 4.3a); `Down()` — пересоздаёт обе таблицы.
  Сущности `User`/`Person`, их `DbSet` и конфиги удалены из `AppDbContext`
  (размораживание §15), snapshot обновлён. Репетиция на восстановленной
  из бэкапа временной копии: `migrate` → таблицы удалены, `UserFiles` на
  месте; откат до `20261127001848` → `Down()` пересоздал таблицы.
- **Тесты**: `JwksUnavailableTests.ProtectedEndpoint_WithoutCookie_
Returns401` восстановлен (потерян с `LegacyTokenTests`; защищённый
эндпоинт без токена → 401, теперь на `/api/models`).

### 21.2 Состояние данных (не изменено)

Живая БД монолита как была: `"Users"` (34), `"Persons"` (34),
`"UserFiles"` (24 — все с не-GUID `user_id`), `__EFMigrationsHistory`
(2 записи — новая миграция на живую БД **не применялась**). S3 — 51
объект. Кодовый rollback-тег: `pre-auth-cleanup`.

### 21.3 Что остаётся на 4.3c.2b (отдельная явная команда человека)

1. свежий `pg_dump` обеих БД → 2. `migrate` в живой БД → 3.
`orphan-cleanup.py --mode dry-run` (сверка с §21.1) → 4.
`orphan-cleanup.py --mode apply` (backup-копия 48 объектов + удаление) →
5. smoke-проверки. Rollback: restore `pg_dump`. Решения, ожидающие
человека: запускать ли 4.3c.2b, судьба 3 несвязанных объектов, срок
хранения бэкапов.

### 21.4 Валидация

`make test-monolith` — 15/15 (включая `MigrationPreservationTests` с новой
миграцией в цепочке и восстановленный no-token-тест); тесты cleanup-
harness (T1–T4) — все проверки прошли; `sha256sum -c manifest.txt` — OK;
restore-проверка — OK (таблицы и числа строк совпадают); rehearsal
миграции up/down на временной копии — OK.

## 22. Удаление Users/Persons применено (шаг 4.3c.2b, 2026-11-28, ADR 0018 §17)

### 22.1 Что изменилось

4.3c.2b — разрушительное применение по явной команде человека (полный
порядок, бэкапы, rollback — ADR 0018 §17):

- **Безопасность one-shot (первый коммит ветки):** `monolith-migrate`
  получил `MONOLITH_MIGRATE_TARGET` (дефолт в compose —
  `20261127001848_UserFilesUserIdToText`, т.е. до разрушительной
  миграции); обычный `make up` больше **не может** удалить `Users`/
  `Persons` сам. Полная цепочка — только `make migrate-monolith-full`
  (`MONOLITH_MIGRATE_TARGET=full`, `compose run --rm`, блокирует до
  завершения).
- **Cleanup-скрипт** (`legacy/monolith/tools/orphan-cleanup.py`) получил
  скоуп `--scope unreferenced` (отдельное удаление объектов, не
  привязанных ни к одной строке `UserFiles`; БД в этом скоупе — read-only)
  и тесты T5–T6 в harness.
- **Применено:** 24 сиротские строки `UserFiles` и 48 S3-объектов
  удалены (копии 48 объектов — в `~/backups/3dpaint/20261128-202108/
  orphan-objects/`); 3 несвязанных тестовых объекта удалены отдельной
  командой (копии — `unreferenced-objects/`); миграция
  `20261128170914_DropUsersAndPersons` применена к живой dev-БД через
  `make migrate-monolith-full`.

### 22.2 Состояние данных после шага

- БД монолита: таблицы `"UserFiles"` (0 строк) и
  `__EFMigrationsHistory` (3 записи); `"Users"`/`"Persons"` **удалены**.
- S3-бакет `userdata`: **пуст** (0 объектов).
- Бэкапы (хранить 30 дней, напоминание в README):
  - **#1** — `~/backups/3dpaint/20261128-161732/` (4.3c.2a, до всех
    изменений 4.3c.2b),
  - **#2** — `~/backups/3dpaint/20261128-202108/` (сразу перед apply;
    содержит все 51 backup-копию объектов + логи dry-run/apply).
  Оба проверены restore; rollback-команды — ADR 0018 §17.

### 22.3 Поведение

- Монолит стартует против зачистленной схемы; live smoke через Gateway:
  register → `/api/me` → upload GLB (строка с GUID-`sub`) → библиотека →
  DELETE — весь цикл работает, тестовые данные удалены по обычному API.
- `make test` — монолит 15/15, Gateway 72/72; `make test-auth` — 32/32;
  `make e2e` — 34 passed; `make e2e-short` — 1 passed;
  `make e2e-https` — 36 passed; `make check-prod` — PASS.

### 22.4 Фаза 4 завершена

План (IMPLEMENTATION_PLAN.md, раздел Фазы 4) отмечен выполненным.
Следующий шаг — Фаза 5 (Model Service); при его начале — проверить, что
`MONOLITH_MIGRATE_TARGET` разблокирован только если монолит ещё жив (на
момент завершения 4.3c.2b пин оставлен: `make up` — no-op и после drop,
EF не откатывает).

## 23. Models Service = бывший монолит, .NET 10 (шаг 5.0, 2026-11-28, ADR 0019)

### 23.1 Что сделано

- **Каталог:** `legacy/monolith/` → `services/models/` (`git mv`, история
  сохранена; коммит `2b9c9af`). Каталог `legacy/` закрыт.
- **Проект/сборка:** `LoginAndReg` → `ThreePaint.Models` (csproj, sln,
  namespaces, Dockerfile). Тесты — `ThreePaint.Models.Tests`
  (`ModelsAppFactory`).
- **.NET 10 (LTS)** для Models (коммит `0f3e620`): TFM `net10.0`,
  `TreatWarningsAsErrors`, `Nullable enable`. Все .NET-сервисы (Models,
  Auth, Gateway) теперь на одной версии — один SDK-образ в Makefile
  (`DOTNET_SDK_IMG = mcr.microsoft.com/dotnet/sdk:10.0`), корневой
  `global.json` = `10.0.404`, `services/gateway/global.json` удалён
  (различий не осталось; в Docker pin — тег `sdk:10.0`).
- **Compose:** сервис `web` → `models`, `monolith-migrate` →
  `models-migrate`; стенд тестов `infra/compose.models-test.yml`
  (бывш. `compose.monolith-test.yml`), БД/бакеты стенда `models_test` /
  `models_mig_test`.
- **Env (координированное переименование, коммит `06cc1c8`):**
  `MONOLITH_JWKS_URL`/`MONOLITH_JWKS_REQUIRE_HTTPS`/
  `MONOLITH_JWKS_REFRESH_THROTTLE_SECONDS` → `MODELS_JWKS_*`;
  `MONOLITH_MIGRATE_TARGET` → `MODELS_MIGRATE_TARGET` (safety-pin — тот
  же: `20261127001848_UserFilesUserIdToText`); Gateway: ключ конфига
  `Upstream:Monolith` → `Upstream:Models` (YARP cluster/route `monolith`
  → `models`); E2E: `E2E_WEB_PORT` → `E2E_MODELS_PORT`
  (`E2E_SHORT_MODELS_PORT`, `E2E_HTTPS_MODELS_PORT`),
  `E2E_MONOLITH_URL` → `E2E_MODELS_URL`.
- **Пакеты (стабильные 10.x):** JwtBearer 10.0.15, EF Core 10.0.15
  (Design/Tools), Npgsql.EntityFrameworkCore.PostgreSQL 10.0.4,
  System.IdentityModel.Tokens.Jwt 8.23.0, Minio 7.0.0 (не меняется),
  Swashbuckle.AspNetCore 7.2.0 (не меняется). Тесты: Mvc.Testing
  10.0.15, Test.Sdk 18.12.0, Npgsql 10.0.4.
- **Migrations не тронуты** (та же сборка, те же имена);
  `has-pending-model-changes` — чисто.

### 23.2 Документация и терминология

Живая документация (README, CURRENT_STATE, TECH_DEBT, комментарии кода)
говорит «сервис Models» / «Models Service»; исторические записи (шаги
до 5.0, ADR 0001–0018) не переписаны. Rollback 5.0 — тег
`pre-models-rename`.

### 23.3 Валидация (2026-11-29)

- `make test` — Models 15/15 (net10.0), Gateway 72/72 (net10.0).
- `make test-auth` — 32/32 (net10.0).
- `make e2e` — 34/34; `make e2e-short` — 1/1; `make e2e-https` — 36/36.
- `make check-prod` — PASS.
- Live smoke через Gateway: регистрация → `/api/me` → `/api/models` →
  `/api/config` — 200/201; `/swagger/**` через Gateway — 404 (по дизайну),
  напрямую на dev-портах — 200; редиректы `/` и `/Home/**` → `/spa/`;
  неизвестный путь — 404.
- `dotnet ef migrations has-pending-model-changes` — «No changes have been
  made to the model since the last migration» (миграции не тронуты).
- Frontend: `npm run gen:api:check` (схема без изменений — изменились только
  title/description OpenAPI-документа), lint, 127/127 unit-тестов, сборка.
- Чистая сборка образа (`--no-cache`), до/после:
  - до (тег `pre-models-rename`, .NET 8): 64.2 с; образ 340 МБ / 96.4 МБ gzip.
  - после (.NET 10): 56.2 с; образ 359 МБ / 96.6 МБ gzip
    (+19 МБ без сжатия — runtime .NET 10; gzip почти не меняется).

## 24. Целевая сущность Models: Model + статус-машина (шаг 5.1, 2026-11-29, ADR 0020)

### 24.1 Схема БД

Таблица `UserFiles` адаптирована **на месте** миграцией
`20261129005535_ModelsTargetEntity` (preserving: rename + бэкилл +
затягивание NOT NULL, без drop/recreate):

- Таблица: `"Models"`.
- Переименованы: `user_id → owner_id`, `file_name →
  original_file_name`, `storage_path → original_object_key`,
  `thumbnail_path → preview_object_key`, `file_size → size_bytes`.
- Добавлены: `name` (varchar 255, NOT NULL), `glb_object_key`
  (varchar 500, nullable), `bounding_box` (jsonb, nullable), `has_uv`
  (bool, nullable), `face_count`/`vertex_count` (int, nullable),
  `description` (text, nullable), `content_type` (varchar 100, NOT
  NULL), `status` (text, NOT NULL), `failure_code` (varchar 50,
  nullable), `failure_reason` (text, nullable), `updated_at`
  (timestamptz, NOT NULL).
- Бэкилл legacy-строк (каждая — завершённая v1-загрузка):
  `status = 'Ready'`, `name = original_file_name`,
  `glb_object_key = original_object_key`,
  `content_type = 'application/octet-stream'`,
  `updated_at = created_at`.
- Индексы: `IX_Models_owner_id_original_file_name` (unique; **с 5.2 —
  не-уникальный**, миграция `20261129044554_ModelsFileNameIndexNonUnique`,
  ADR 0020 послесловие / ADR 0021 §9), `IX_Models_owner_id_created_at`
  (DESC), `IX_Models_status`; старые `IX_UserFiles_*` удалены.
- `Down()` обратим (ADR 0020 §1).

Safety-pin `MODELS_MIGRATE_TARGET` (compose + `.env.example`):
`20261127001848_UserFilesUserIdToText` →
`20261129005535_ModelsTargetEntity` — и свежая, и существующая БД
получают цепочку до этой головы.

### 24.2 Код

- Домен (`services/models/Domain/`): `ModelStatus` (5 состояний),
  `ModelStatusMachine` (единственная точка переходов по диаграмме
  ARCHITECTURE.md §4.2; `Ready` — терминальное),
  `InvalidModelStatusTransitionException`; `MoveTo` требует
  `FailureReason` для `Failed` и очищает её при выходе из `Failed`.
- Сущность: `UserFile` → `Model` (`git mv`, история сохранена);
  `AppDbContext` — `DbSet<Model> Models`, jsonb-маппинг `bounding_box`.
- Загрузка (v1): `ModelsApiController`/`UserFilesController` создают
  `Model` сразу со статусом `Ready` (событий и processing-пайплайна
  пока нет — шаги 5.2–5.3).
- API: `ModelDto`/`ModelDetailDto` + `status`, `hasUv`,
  `failureReason`; старые поля не удалялись (контракт аддитивный).
- Инструменты: `orphan-cleanup.py` / `test-orphan-cleanup.sh` — новая
  схема (`Models`, `owner_id`, `original_object_key`,
  `preview_object_key`, `original_file_name`).

### 24.3 Frontend

- `schema.ts` перегенерирован из OpenAPI (`status`/`hasUv`/
  `failureReason` в `ModelDto`/`ModelDetailDto`).
- Библиотека: бейдж статуса на карточке только для статусов ≠ `Ready`
  (v1-модели — без бейджа); неизвестный статус выводится как есть
  (`model-status.ts` + тесты).

### 24.4 Валидация (2026-11-29)

- `make test` — Models 53/53 (15 старых + 37 статус-машины +
  1 adaptation), Gateway 72/72.
- `make test-auth` — 32/32 (не затронут, sanity).
- `make e2e` — 34/34 (обновлён чек DTO: набор полей += status/hasUv/
  failureReason); `make e2e-short` — 1/1; `make e2e-https` — 36/36.
- `make check-prod` — PASS.
- `dotnet ef migrations has-pending-model-changes` — чисто.
- Миграция применена к dev-БД: данные сохранены, `Models` с целевой
  схемой (проверено `\d "Models"`).
- Frontend: `gen:api:check`, lint, 131/131 unit-тестов (4 новых —
  `model-status`), сборка.

## 25. Presigned-загрузка напрямую в S3 (шаг 5.2, 2026-11-29, ADR 0021)

### 25.1 Новый поток загрузки (серверная часть)

- `POST /api/models` (JSON `{name, fileName, sizeBytes, contentType}`,
  JWT): валидация (имя ≤ 255 без управляющих; fileName — базовое имя,
  NFC, расширение из `Upload:AllowedExtensions`; `0 < sizeBytes ≤
  MaxUploadBytes`; MIME regex) → `Model(Status=Pending)` → `201
  {id, uploadUrl, headers, expiresAt}`. Ключ объекта
  `{ownerId}/{modelId}/original/{sanitizedName}` строится только на
  сервере. Квота: > `PresignedUpload:PendingQuota` (дефолт 20)
  Pending-моделей на владельца → `429`.
- `POST /api/models/{id}/complete` (JWT): объект есть + размер =
  заявленному + GLB-заголовок (первые 12 байт: presigned GET +
  `Range: bytes=0-11`) → `Pending→Uploaded→Processing→Ready` (TEMP до
  Фазы 6, `// TEMP:` в коде) и `size_bytes` := фактический размер
  (TD-32 закрыт для нового потока). Идемпотентен для
  `Uploaded/Processing/Ready` (200); `Failed` → 409; объекта нет →
  409 (модель остаётся Pending); размер/GLB не сошлись → `Failed` +
  удаление объекта + 422. Чужой/чужой `id` → 404.
- Конкурентность: атомарный условный SQL-UPDATE на claim перехода;
  параллельные complete дают один результат (тест: 8 вызовов).
- Cleanup: `PendingModelCleanupService`/`PendingModelCleanupWorker`
  (hosted, часовой цикл, батчи 100): Pending старше
  `PresignedUpload:PendingExpiryHours` (дефолт 6 ч, замечание к 5.2) —
  сначала объект,
  потом строка; устойчив к ошибкам S3.
- Oграничение размера — **вариант (c)** ADR 0021: presigned PUT SeaweedFS
  не ограничивает размер (a/b live-отклонены), поэтому — проверка на
  complete + cleanup; остаточный риск — TD-34.
- Presigned URL — против `Minio:PublicEndpoint` (`PUBLIC_S3_ENDPOINT`),
  внутренний хост `storage:9000` в URL не попадает (тесты). Presigned-
  флоу сам создаёт бакет (SeaweedFS auto-create из presigned PUT требует
  Admin-ключ — не настраиваем).
- Конфиг: `MODELS_UPLOAD_URL_EXPIRY_MINUTES=15`,
  `MODELS_PENDING_QUOTA=20`, `MODELS_PENDING_EXPIRY_HOURS=6` (в
  `.env.example`); лимит размера — существующий `MAX_UPLOAD_BYTES`.
- v1-multipart-эндпоинт **не тронут** (удаление — 5.3); SPA ещё не
  переведён (5.3).
- `schema.ts` перегенерирован (`CreateModelRequest/Response`,
  `CompleteModelResponse`; `downloadUrl` — nullable для Pending/Failed).

### 25.2 Валидация (2026-11-29)

- `make test` — Models 78/78 (+12 presigned + public-endpoint),
  Gateway 72/72.
- `make test-auth` — 32/32 (sanity).
- `make e2e` — 40/40 (новых 6: `presigned-upload.spec.ts`, PUT из
  браузера — реальная CORS-проверка, через Gateway); `make e2e-short`
  — 1/1; `make e2e-https` — 42/42 (те же 6 на HTTPS-стенде).
- `make check-prod` — PASS.
- Frontend: `gen:api:check`, lint, 131/131 unit-тестов, сборка.
- Миграция `20261129044554_ModelsFileNameIndexNonUnique` применена к
  dev-БД (не-уникальный индекс; `MODELS_MIGRATE_TARGET` поднят до этой
  головы).

## 26. SPA на presigned-загрузке (шаг 5.3, 2026-11-29, ADR 0021 §10)

SPA переведена с multipart на presigned-флоу (ADR 0021 §10). Multipart-
эндпоинт `POST /api/files/upload` и `upload-client.ts` **остаются в коде,
но не вызываются** (удаление — отдельный шаг после подтверждения, план —
в отчёте 5.3).

### 26.1 Клиент (`frontend/src/features/upload/`)

- `presigned-upload-client.ts` — новый клиент: `POST /api/models`
  (через общего `api`-клиента, single-flight refresh 401 без изменений)
  → XHR PUT в S3 (байтовый прогресс, abort; шлются только заголовки из
  ответа create) → `POST /api/models/{id}/complete`. Таймауты: PUT 10
  минут, create/complete по 5 минут. Сетевой сбой PUT — один
  автоматический повтор; 403 (истёкшая/чужая ссылка) — «Повторить»
  вручную, без авто-создания дубля.
- `upload-queue.ts` — переписан под новый клиент: стадии queued /
  preparing / uploading (прогресс) / checking / done / canceled /
  error; отмена после create — abort + best-effort `DELETE
  /api/models/{id}`; повтор — новая запись, устаревшая Pending-строка
  (кроме 422) удаляется перед стартом; 401 → `onSessionExpired`.
- `hidden-model-ids.ts` + `UploadPanel.tsx` — Pending-строка
  создаваемой модели скрывается из списка библиотеки, пока идёт
  загрузка (queue-строка — единственный виджет); список рефетчится
  после complete.
- `UploadPanel.tsx` — стадии «Подготовка…» / «Загрузка NN%» /
  «Проверка…» / «Готово» / «Отменено» / ошибка + «Повторить»
  (повторяемые) без него (422/400).
- `LibraryPage.tsx` — подписка на `hiddenModelIds`, скрытие Pending-строк
  загружаемых моделей; «нет моделей» показывается только когда нет ни
  строк, ни активных загрузок.
- `upload-client.ts` / `upload-client.test.ts` (v1 multipart) — не
  тронуты, остались как legacy-остаток.

### 26.2 E2E

- `frontend/e2e/upload.spec.ts` переписан под SPA-флоу (8 тестов):
  GLB → «Готово» → карточка → вьюер; два файла; перегруз и не-GLB —
  локальное отклонение (create не шлится); битый GLB → 422-сообщение
  без «Повторить» + карточка «Ошибка обработки»; квота Pending (429,
  стенд `MODELS_PENDING_QUOTA=3`); отмена на середине при CDP-троттлинге
  (карточки нет и после перезагрузки — строка удалена); просроченная
  сессия → логин.
- `frontend/e2e/helpers.ts`: `presignedUpload()` — create → PUT →
  complete из страницы (через Gateway, реальный CORS); `uploadModel` /
  `uploadGlbBuffer` делегируют в него — остальные спеки (library,
  viewer, compressed-glb, gateway-auth, https-viewer) загружают модели
  новым флоу. `viewer.spec.ts` проверил серверный 400 на create для
  не-GLB.
- E2E-стенды (`make e2e`, `e2e-short`, `e2e-https`) получили
  `MODELS_PENDING_QUOTA=3` (квота достижима тестом без 20 моделей).

### 26.3 Замечания к 5.2 (принятые человеком)

- `MODELS_PENDING_EXPIRY_HOURS`: дефолт 24 → **6** (во всех местах:
  код, compose, `.env.example`, ADR 0021, тесты).
- `TD-34` переписана как **предусловие первого прод-деплоя** (квота/
  лимит диска на бакет + алерт объёма), а не «отложено».
- Новый долг `TD-35`: SeaweedFS 4.54 не хранит заявленный `Content-Type`
  presigned PUT (объект — `application/octet-stream`); для прямых
  open-по-ссылке — `response-content-type` в presigned GET;
  SPA-вьюер не страдает.

### 26.4 Валидация (2026-11-29)

- `make test` — Models 78/78, Gateway 72/72.
- `make test-auth` — 32/32 (sanity).
- `make e2e` — 41/41; `make e2e-short` — 1/1; `make e2e-https` — 43/43.
- `make check-prod` — PASS.
- Frontend: `gen:api:check` (схема без изменений), lint, 156/156
  unit-тестов (было 131), сборка.
- Миграции и API-контракт шагом не менялись (только клиент + E2E +
  дефолт `MODELS_PENDING_EXPIRY_HOURS`).

## 27. Gateway валидирует JWT (шаг 5.4, 2026-11-29, ADR 0011 §7, ADR 0018 §18; TD-31 закрыт)

Gateway теперь проверяет access-токен до проксирования — это крайний
рубеж, сервисы (Models/Auth) продолжают валидировать токен сами
(defense in depth). Полный контракт — ADR 0011 §7; здесь только фактическое
состояние кода.

### 27.1 Код Gateway (`services/gateway/`)

- `Security/JwksKeyProvider.cs`, `Security/JwtTokenHeader.cs`,
  `Options/AuthJwksOptions.cs`, `Options/JwtOptions.cs` — копии
  реализации Models (без кросс-ссылки проектов): ленивая загрузка JWKS,
  кэш по `kid`, троттлинг неизвестного `kid` (30 с), сбой JWKS — кэш не
  сбрасывается, результат — 401, а не 500; single-flight fetch —
  конкурентные cold-cache-запросы ждут один in-flight fetch и получают
  его реальный результат (TD-39).
- `Middleware/ProtectedApiMiddleware.cs` — явный allowlist публичных
  `/api/**`-путей (default-protected): `/api/auth/login`,
  `/api/auth/register`, `/api/auth/refresh`, `/api/auth/logout`,
  `/api/config`, `/api/health`; остальное `/api/**` —
  `AuthenticateAsync`/`ChallengeAsync` по схеме JwtBearer. Non-`/api`
  маршруты — мимо middleware. На всех `/api/**` удаляются клиентские
  `X-User-*` и `X-Forwarded-User`.
- `Program.cs` — `AddJwtBearer`: cookie `jwt` (приоритет) **или**
  `Authorization: Bearer` (явный Bearer-fallback в `OnMessageReceived` +
  prefetch JWKS до валидации); RS256 единственный алгоритм, `kid`
  обязателен, issuer/audience/expiry, `ClockSkew` из
  `JWT_CLOCK_SKEW_SECONDS`. `OnChallenge` — `401` `application/problem+json`
  (title `Unauthorized`, detail `Not authenticated`) +
  `WWW-Authenticate: Bearer` — неотличим от сервисного 401. Отсутствие
  `AuthJwks:Url`/issuer/audience — fail-fast при старте; недоступный
  Auth не блокирует старт (health отвечает).
- Порядок middleware: correlation → Serilog → rate limit →
  `UseForwardedHeaders` → origin (CSRF) → **authn** → root-redirect →
  Razor-редиректы → health → YARP.
- Зависимость: `Microsoft.AspNetCore.Authentication.JwtBearer 10.0.15`
  (тесты: `System.IdentityModel.Tokens.Jwt 8.23.0`).

### 27.2 Конфигурация

- `infra/compose.yml` (gateway): `AuthJwks__Url` из
  `GATEWAY_JWKS_URL` (дефолт `http://auth:8080/.well-known/jwks.json`),
  `AuthJwks__RequireHttps` из `GATEWAY_JWKS_REQUIRE_HTTPS` (дефолт
  false), `AuthJwks__RefreshThrottleSeconds` из
  `GATEWAY_JWKS_REFRESH_THROTTLE_SECONDS` (дефолт 30); issuer/audience —
  существующие `AUTH_JWT_ISSUER`/`AUTH_JWT_AUDIENCE`, clock skew —
  `JWT_CLOCK_SKEW_SECONDS`.
- `infra/env/.env.example` — раздел «Gateway JWT validation (step 5.4, TD-31)».

### 27.3 Тесты Gateway

- `tests/JwtAuthTests.cs` (34 теста): полный перебор защищённых
  маршрутов (включая неопубликованный `/api/auth/anything/deeper`),
  публичные пути без токена (с Auth-заглушкой), cookie vs Bearer
  (приоритет, «invalid cookie не падает в Bearer»), чужой ключ, `alg=none`,
  HS256-подмена, неверные issuer/audience, истёкший токен, токен без
  `kid`, троттлинг неизвестного `kid` (1 fetch за окно), JWKS-сбой → 401
  (не 500) + старт без Auth, strip `X-User-*`/`X-Forwarded-User` (в т.ч.
  на публичных путях), порядок origin→authn (чужой Origin → 403 до 401),
  форма 401 + `WWW-Authenticate: Bearer`.
- `tests/JwksConcurrentColdCacheTests.cs` (TD-39): 8 параллельных
  запросов на холодный JWKS-кэш при искусственно замедленном (1.5 с) fetch
  → все 200, ровно 1 fetch (до фикса waiting-запросы детерминированно
  получали ложный 401 после 1-с lock-wait).
- Существующие тесты Gateway обновлены: фабрики — `TestAuth.UseTestJwks()`
  (`tests/TestAuth.cs`, `tests/JwksTestServer.cs`, `tests/TestTokens.cs` —
  копии Models-хелперов), protected-маршруты в роутинг-тестах — с
  валидным cookie (`UseValidCookie()`), мутации — с валидным Origin.

### 27.4 Сопутствующие находки

- **TD-39** (исправлен 2026-12-02): ложные 401 при конкурентном первом
  JWKS-fetch (продолжение TD-36; флейк e2e-https на свежем стенде):
  `_fetchLock.Wait(1s)` в `EnsureLoadedAsync` (одинаковый код Models и
  Gateway) отдавал `Throttled` → 401 каждому конкурентному вызывающему,
  пока первый fetch (холодный DNS + нагруженный хост) длился дольше 1 с.
  Single-flight: первый вызывающий стартует fetch, остальные ждут ту же
  task и получают реальный результат; fetch не привязан к отмене чужого
  запроса (предел — HttpClient-таймаут 5 с; таймаут → `FetchFailed` →
  401, не 500); троттлинг неизвестного `kid` сохранён. Регрессия —
  `tests/JwksConcurrentColdCacheTests.cs` (Models и Gateway).
- **TD-36** (исправлен 2026-11-30): latent-баг Models — Bearer принимался
  только после прогрева JWKS-кэша cookie-запросом (live-проба:
  `bearer-fresh=401`, `cookie=200`, `bearer-after-cookie=200`).
  `OnMessageReceived` теперь читает Bearer-fallback явно (cookie —
  приоритет), как в Gateway; регрессионный тест —
  `services/models/tests/JwksBearerColdCacheTests.cs`.
- **TD-37**: мёртвый ключ `Upstream:Monolith` в
  `services/gateway/appsettings.json` (после 5.0 upstream — `Models`).

### 27.5 Валидация (2026-11-29)

- `make test` — Models 78/78, Gateway 107/107 (было 72; +34
  `JwtAuthTests`, обновлённые существующие).
- `make test-auth` — 32/32 (sanity).
- `make e2e` — 41/41; `make e2e-short` — 1/1 (5-секундные токены:
  refresh через Gateway работает); `make e2e-https` — 43/43.
- `make check-prod` — PASS.
- Frontend: `gen:api:check` (схема без изменений) — OK.
- Live-смоук через dev-Gateway (после `make up`): protected-маршрут без
  токена — 401 problem+json + `WWW-Authenticate: Bearer`; публичные
  `/api/config`/`/api/health`/login/register — без токена; мутация без
  Origin — 403 (origin до authn); cookie и Bearer (включая холодный
  JWKS-кэш — Bearer-fallback работает) — 200; garbage-токен — 401;
  create/delete без токена — 401.
- Migrations, OpenAPI-схемы и API-контракт шагом не менялись.

## 28. Удаление multipart-загрузки (шаг 5.5, 2026-11-30, ADR 0021 §11; TD-13/22/28/32 закрыты)

Presigned-флоу (5.2–5.3) стал единственным путём загрузки; v1-multipart
удалён целиком. Контракт и решения — ADR 0021 §11; здесь фактическое
состояние кода.

### 28.1 Удалено

- `POST /api/files/upload` и `GET /api/files` (`UserFilesController`
  удалён) — SPA и тесты на них не ссылались (проверено grep-аудитом до
  удаления; E2E-спеки upload-limit перенесены на presigned, коммит 1
  5.5).
- `IFileStorageService.UploadFileAsync` / `GetUserFilesAsync` и
  реализация `FileStorageService.UploadFileAsync` + `ValidateFile` /
  `ValidateGlbFile` / `GetUniqueFileNameAsync` (GLB-magic-проверка при
  загрузке больше не нужна: не-GLB ловится на `complete`, 422 +
  `Failed` + удаление объекта).
- `FormOptions`-конфигурация в Models `Program.cs` (`ValueLengthLimit`,
  `MultipartBodyLengthLimit`, `MemoryBufferThreshold` — вместе с ней
  закрыта TD-13: памятиной буферизации файлов больше нет по
  построению).
- `DocInclusionPredicate` в Models `Program.cs` — он скрывал только
  `UserFiles.Upload` из OpenAPI (TD-22 закрыта).
- `UploadOptions.BodySlack` (+1 MiB multipart-envelope).
- `MaxUploadBytes` из конфига Gateway (env и `appsettings.json`).
- Фронтенд: `upload-client.ts` + `upload-client.test.ts` (v1 multipart),
  `buildExactSizeGlb` из `glbfactory.ts` (её смысл был в
  multipart-envelope).
- `services/models/tools/orphan-cleanup.py` + harness
  `test-orphan-cleanup.sh` / `test-stand-override.yml` — одноразовый
  legacy-инструмент 4.3c.2b (orphan-строки БД + неосновные S3-объекты
  multipart-эры); задача выполнена и задокументирована (ADR 0018 §16),
  сироты presigned-эры чистит `PendingModelCleanupService`.
- E2E: `trackUploadRequests()` (multipart-специфичный request-tracking)
  удалён, хелперы `uploadModel()`/`uploadViaUi()` — presigned-флоу
  (create → PUT uploadUrl → complete).

### 28.2 Лимиты (с 5.5)

- **Body-лимит API** — фиксированные **1 MiB** в Gateway и Models;
  API-запросы — маленький JSON, файл через API не ходит. В Gateway лимит
  держит `ApiBodyLimitMiddleware` (до YARP, только `/api/**`): pre-check
  на Content-Length **и drain** — middleware сначала читает и выбрасывает
  тело (до дрейн-капа 8 MiB), затем отвечает полный 413. Зачем drain:
  413 Kestrel приходит в потоке тела и обрывает соединение — прямой клиент
  видит 413, а edge-прокси (Caddy) превращает обрыв в 502; кроме того,
  оборванное соединение отравляет keep-alive-пул клиента — *следующий*
  запрос на том же соединении падает в 502 (воспроизведено: undici, два
  последовательных oversized-POST — второй стабильно 502, после drain
  20/20 чистых 413). Кestrel-лимит в Gateway = дрейн-кап (8 MiB), а не
  1 MiB: 1 MiB — уровень middleware, Kestrel — backstop для тел без
  Content-Length (chunked) и потолок дрейна. В Models — Kestrel
  `MaxRequestBodySize` = `UploadOptions.ApiBodyLimitBytes` (1 MiB).
- **Лимит размера файла** — `MAX_UPLOAD_BYTES` (дефолт 100 MiB) остался
  **app-level** проверкой: `POST /api/models` (create) валидирует
  `sizeBytes` против него и отвечает читаемым `400 ProblemDetails`
  (`превышает лимит`). Расхождение фактического размера с заявленным
  ловится на `complete` (422, ADR 0021 §3).
- `GET /api/config` продолжает отдавать `{maxUploadBytes,
  allowedUploadExtensions}` из того же источника.

### 28.3 Тесты

- E2E `library.spec.ts`: over-limit — `create` с `sizeBytes =
  maxUploadBytes + 1` → `400` (`превышает лимит`) напрямую в Models
  (`E2E_MODELS_URL`); exactly-at-limit — `create` с `sizeBytes =
  maxUploadBytes` через Gateway → `201` (`id` + `uploadUrl`).
- Models: `ApiHelpers.PresignedUploadAsync` (create → PUT → complete) —
  теперь и `OwnerResolutionTests` (IDOR-покрытие сохранено), и
  `ApiHelpers` без multipart-хелперов; `JwksBearerColdCacheTests`
  (TD-36) не тронуты.
- Gateway: `ApiBodyLimitTests` (over-limit POST `/api/models` → 413
  ProblemDetails и upstream не видит запрос; exactly-at-limit → 200;
  over-limit публичный POST `/api/auth/login` → 413 без токена; 2 MiB
  тело — дрейн и 413; ~2 MiB + 12345 — дрейн и 413);
  роутинг- и JWT-тесты перебраны на `/api/models` (маршруты
  `/api/files*` из перебора удалены).
- E2E `presigned-upload.spec.ts`: over-limit JSON create → 413 через
  Gateway (http и https-станд) и over-limit login → 413 (без сессии).

### 28.4 Валидация (2026-11-30)

- `make test` — Models 78/78, Gateway 110/110 (+5 `ApiBodyLimitTests`:
  3 pre-check + 2 drain).
- `make test-auth` — Auth 32/32.
- `make e2e` — 43 passed, 2 skipped (2 skipped — как в 5.4; +2 новых 413);
  `make e2e-short` — 1 passed; `make e2e-https` — 45/45 (413 проходит
  и через Caddy, включая повторные запросы на том же соединении);
  `make check-prod` — PASS.
- Frontend: lint/test/build (146 тестов, −1 файл v1-клиента),
  `gen:api` — `schema.ts` пересобран (−33 строки: `/api/files`,
  `/api/files/upload`).
- Swagger Models (live, dev-стэк): путей `/api/files*` нет.

  Промежуточные итерации: (1) 413 через Caddy первоначально падал в 502
  (Kestrel отвечает 413 в потоке тела и обрывает соединение) — исправлено
  pre-check на Content-Length в `ApiBodyLimitMiddleware`; (2) после
  pre-check 502 всё равно появлялся на *следующем* запросе pooled-
  соединения (Caddy/undici переиспользуют соединение, которое гейтвей уже
  обронил) — исправлено drain тела до 413 (см. §28.2 и ADR 0021 §11);
  воспроизведение: 20/20 последовательных oversized-пар 413 без 502.

## 29. Дизайн-система «тёмное стекло» (шаг 3c.6, 2026-11-30, ADR 0022)

Только внешний вид SPA: поведение, API, роутинг и логика не менялись.
Полный контракт — ADR 0022; здесь фактическое состояние кода.

### 29.1 Код фронтенда (`frontend/src/`)

- `styles/tokens.css` — новый: единый источник дизайн-токенов. Палитра
  (решение человека 2026-11-30): фон `--bg: #0D0D12`, primary
  `--accent: #8A2BE2`, secondary `--accent-text: #00F0FF`; стеклянные
  поверхности `--glass: rgba(23, 23, 31, 0.55)` + `blur(24px) saturate(1.25)`.
  Семантические токены: `--success: #34D399` (Ready/успех),
  `--warning: #FBBF24` (Pending/Processing), `--danger: #FB7185`
  (Failed/ошибки). Контрасты всех текстовых цветов задокументированы в
  комментариях и в ADR 0022 (все ≥ 4.5:1; `--accent` — только
  крупный текст/не-текст, 3.25:1).
- `index.css` — переписан на токены: тёмный фон, glassmorphism, hex-паттерн
  на `body::before` (SVG data-URI, `position: fixed`, `z-index: -1`,
  `pointer-events: none`) + два радиальных свечения (фиолетовое/голубое),
  видимое `:focus-visible` (2 px cyan outline + glow),
  `prefers-reduced-motion`, `min-height: 44px` (`--touch-target`) при
  `pointer: coarse` (инлайновые текстовые ссылки — inline-исключение
  WCAG 2.5.8). Инлайновые цвета в компонентах не используются
  (исключение — ширина прогресс-бара, не цвет).
- `main.tsx` — импорты self-hosted шрифтов `@fontsource` (Inter 400/500/600,
  Montserrat 600/700; подмножества `latin` + `cyrillic`, `font-display:
  swap`) и `styles/tokens.css`. Никаких внешних доменов шрифтов.
- `index.html` — `<meta name="theme-color" content="#0d0d12">`.
- `App.tsx` — catch-all роут `*` рендерит `NotFoundPage` (раньше —
  редирект на index); `features/notfound/NotFoundPage.tsx` — новый
  экран «Страница не найдена» (гласс-карточка, код 404 Montserrat,
  ссылка «На главную» → index redirect). Голый `/` — без изменений.
- `features/viewer/ModelScene.tsx` — `BACKGROUND` `#15151d` → `#0d0d12`
  (= `--bg`): full-bleed canvas сливается со страницей.

### 29.2 Проверки и артефакты

- `e2e/design-a11y.spec.ts` — axe-core (WCAG 2.0/2.1 A+AA): ноль
  serious/critical на login, register, library-empty, library-with-models,
  viewer; Tab-ордер login-формы (Логин → Пароль → Войти →
  Зарегистрироваться) и upload-панели (Выбрать файлы → file-input → Выйти);
  видимое focus-кольцо; мобильный 390×844 (`isMobile`, coarse pointer):
  нет горизонтального оверфлоу на login и library, все block-контролы
  (кнопки, поля) ≥ 44 px.
- `e2e/design-screenshots.spec.ts` — регенерирует 21 PNG в
  `docs/screenshots/3c6-*.png` (1280×800 и 390×844): login (+ошибка),
  register (+заполненная, mobile), library (empty / with models / with
  Failed card), upload-очередь (ошибка с «Повторить» / в процессе — PUT
  удержан Playwright-route), viewer (ready / loading — S3-ответ удержан /
  parse error — битый GLB / context loss — `WEBGL_lose_context`),
  «Модель не найдена» (неизвестный id), SPA 404 (desktop + mobile).
  Pixel-to-pixel сравнение тестами не ведётся — референсы для человека
  (решение человека).
- three.js/WebGL не подключаются вне вьюера: в собранном `index`-чанке
  `grep WebGL`/`grep THREE` = 0; в `ViewerPage`-чанке — есть (ленивая
  загрузка).

### 29.3 Размер (база — tip шага 5.5, 3ba563f)

| Ассет | Было | Стало | Δ |
|---|---|---|---|
| `index` JS | 328.08 kB / gzip 102.97 | 328.55 kB / gzip 103.13 | +0.47 kB / **+0.16 kB gzip** |
| `ViewerPage` JS | 1,012.11 kB / gzip 272.41 | 1,012.11 kB / gzip 272.41 | 0 |
| `glb-decoders` JS | 94.95 kB / gzip 34.87 | 94.95 kB / gzip 34.88 | ≈0 |
| `index` CSS | 5.45 kB / gzip 1.59 | 14.18 kB / gzip 3.52 | +8.73 kB / +1.93 kB gzip |
| Шрифты woff2 | — | 155.7 kB (10 файлов, Inter+Montserrat, latin+cyrillic) | новый ассет |

Главный JS-чанк +0.16 kB gzip (без шрифтов) — в бюджете ≤ ~25 kB; шрифты
в пределах бюджета ≤ ~400 КБ (woff2 155.7; + woff-fallback ≈ 190).

### 29.4 Примечание: rate-limit refresh на https-стенде (TD-38)

Расширенный сат (65 тестов против 45) на https-стенде стабильно
превышал дефолтный refresh-лимит 30/мин (TD-25, per client IP): каждый
свежий контекст вызывает `/api/me` → 401 → `/api/auth/refresh`, и за
прогон ~30 с лимит упирается (в одном прогоне зафиксировано 136
refresh-429) — `session.spec` (ждёт ровно 401) падал. В `Makefile`
(`COMPOSE_E2E_HTTPS`) перенесён уже утверждённый в TD-38 оверхайд
`RATE_LIMIT_REQUESTS_PER_MINUTE=1000 RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE=1000`
— содержательно идентичный ветке `step/5-4b-td38-e2e-flake`, поэтому
merge обеих веток в любом порядке сходится без конфликтов. Второй ханк
TD-38 (15 с expect-timeout) сюда не переносился: expect-таймаутов на
3c.6 не наблюдалось.

## 30. Каркас библиотеки и токены legacy (шаг 3c.7b-2, 2026-12-03, ADR 0022 «Поправка 3c.7b-2»)

Внешний вид: поведение, API, роутинг и тексты не менялись (единственное
новое — бейджи статусов и состояния скелетон/ошибки списка, которые были
и раньше, только перестилезованы; текст бейджей — тот же, что в 3c.2).
Полный контракт — ADR 0022 «Поправка (3c.7b-2)» и `docs/design/PORT_PLAN.md`
(P4/P5).

### 30.1 Код фронтенда (`frontend/src/`)

- `styles/tokens.css` — глобальные токены заменены значениями legacy
  («ТЗ → старый»): `--text: #F1F4FF`, `--text-muted: #9CA4BC`,
  `--glass-border: rgba(255,255,255,0.11)`, `--danger: #FF7B9F`,
  `--success: #7CF4CA` (+ `--success-bright: #84FFD2`),
  `--bg-gradient` (единый radial `#171726 → --bg` вместо двух свечений
  3c.6), новые: `--glass-panel`, `--glass-card`, `--glass-blur-card`,
  `--shadow-panel/card/pop`, `--accent-gradient`, `--accent-cyan-gradient`,
  `--accent-glow`, `--radius-card: 24px`, `--touch-target: 2.75rem`,
  `--focus-outline/ring`, `--accent-bright: #C084FC` (текст на
  `--accent-soft`: `--accent-strong` там не проходит AA — 4.06:1).
  Совпавшие `--auth-*` 3c.7b-1 удалены (в `auth.css` — ссылки на
  глобальные); остались auth-специфичные (flip, hero, toggle, инпуты).
- `features/library/library.css` — новый: все стили библиотеки
  (app-shell, sidebar, drawer, карточки, превью/skeleton/fallback,
  бейджи, empty/loading/error, pagination, mobile ≤768px).
- `features/library/Sidebar.tsx` — новый: профиль (имя/логин из
  `/api/me`, инициалы-аватар, cyan-точка), nav только «Библиотека»
  (`aria-current`), «Выйти» (logout + `/login`); mobile — drawer
  (`role=dialog`/`aria-modal` только на mobile), focus trap, Esc,
  outside-click, закрытие по смене маршрута, возврат фокуса на opener;
  `useMediaQuery` через `useSyncExternalStore`.
- `features/library/LibraryPage.tsx` — переписан: app-shell с sidebar,
  mobile topbar с hamburger (`aria-controls="app-sidebar"`), `inert` на
  `.app-content` при открытом drawer, greeting «Привет, {login}»,
  skeleton-сетка (6 карточек) при загрузке, error-состояние с
  «Повторить» (refetch), empty-состояние, pagination без изменений.
- `features/library/LibraryCard.tsx` — новый: превью в слоте 16:10
  (skeleton-shimmer до загрузки, `<img loading=lazy decoding=async
  width/height>`, SVG-placeholder в стиле legacy `ThumbnailService`
  при отсутствии URL или `onError`); имя с truncation + `title`,
  размер/дата, бейджи 5 статусов (+ unknown-fallback), «Открыть 3D»
  (Link), «Удалить» с инлайн-подтверждением.
- `features/library/model-status.ts` — добавлен `modelStatusBadgeClass()`;
  `Ready` теперь показывает бейдж «Готово» (в legacy бейдж был только
  у Ready).
- `index.css` — стили библиотеки вынесены в `library.css`; `.upload-panel`
  на legacy-рецепте glass-panel (один из двух blur-слоев); `.viewer-back`
  — общий стиль кнопок возврата вьюера.
- `features/viewer/ViewerPage.tsx` — логика/WebGL не тронуты; кнопки
  «← В библиотеку» на общем стиле `.viewer-back`.

### 30.2 Проверки и артефакты

- `e2e/library-shell.spec.ts` — новый: drawer (открытие/закрытие, focus,
  inert, Esc, backdrop), fallback-превью по битому thumbnail (`page.route`),
  длинное имя без пробелов без горизонтального оверфлоу, skeleton =
  размер загруженной карточки (bounding box), слот превью 16:10 с/без
  изображения.
- `e2e/design-a11y.spec.ts` — дополнен: axe на библиотеке с моделями во
  всех 5 статусах, на ошибке списка, на открытом мобильном drawer (0
  serious/critical); Tab-ордер библиотеки: sidebar (Библиотека → Выйти)
  перед upload-панелью.
- `e2e/design-screenshots.spec.ts` — новый тест `3c7b2: library shell`
  (5 кадра `docs/screenshots/3c7b2-*.png`: empty, models со статусами
  Ready/Pending/Failed + длинным именем, error, mobile models, drawer
  open; 1280×800 / 390×844). Все `3c6-*.png` перегенерированы после
  замены токенов. `docs/design/compare.html` — трёхколоночный
  (old / 3c.6 / new).
- `e2e/helpers.ts` — `createPendingModel()` (только `POST /api/models` —
  модель остаётся `Pending`), `setModelStatusDb()` (прямой SQL в БД
  одноразового e2e-стенда, только `Uploaded`/`Processing` — состояния,
  недостижимые публичным API во время TEMP-finalize; стенд
  `3dpaint-e2e` уничтожается после прогона).
- Бюджет blur на library: ровно 2 статических `backdrop-filter`
  (`.app-sidebar`, `.upload-panel`); mobile topbar и карточки — без blur.

### 30.3 Размер (база — tip 3c.7b-1, de057f5)

| Ассет | 3c.7b-1 | 3c.7b-2 | Δ (к 3c.7b-1) |
|---|---|---|---|
| `index` JS | 332.23 kB / gzip 104.29 | 338.84 kB / gzip 106.14 | +6.61 kB / **+1.85 kB gzip** |
| `ViewerPage` JS | 1,012.11 kB / gzip 272.41 | 1,012.11 kB / gzip 272.72 | ≈0 / +0.31 kB gzip |
| `glb-decoders` JS | 94.95 kB / gzip 34.87 | 94.95 kB / gzip 34.88 | ≈0 |
| `index` CSS | 22.85 kB / gzip 5.70 | 29.16 kB / gzip 6.89 | +6.31 kB / +1.19 kB gzip |
| Шрифты woff2 | 93.7 kB (Inter-only) | 93.7 kB | 0 |

Рост `index`-чанка 3c.7b-1 + 3c.7b-2 суммарно от базы 3c.6 (gzip 103.13):
**+3.01 kB gzip** — в бюджете ≤ 15 kB; three-чанки не тронуты
(ViewerPage/glb-decoders ≈ 0).

### 30.4 Валидация (2026-12-03)

| Проверка | Команда | Результат |
|---|---|---|
| Типы | `npx tsc --noEmit` | OK |
| Линтер | `npm run lint` | OK (0 ошибок) |
| Unit-тесты | `npx vitest run src` | 15 файлов / 159 тестов — все зелёные |
| Сборка | `npm run build` | OK (размеры в §30.3) |
| OpenAPI | `npm run gen:api:check` | `src/api/schema.ts is up to date` |
| Backend | `make test` | Models 81 + Gateway 111 — 0 failed |
| E2E (http) | `make e2e` | 80 passed, 0 failed |
| E2E (https) | `make e2e-https` | 82 passed, 0 failed |
| Prod-конфиг | `make check-prod` | PASS (дефолты не изменены) |
| Канон. скриншоты | `make screenshots` | 11 passed; 22 `3c6-*` перегенерированы, 5 `3c7b2-*` добавлены |

E2E-покрытие каркаса (новые/обновлённые спеки):

- `library-shell.spec.ts` (6 тестов): drawer на 390px (открытие/закрытие,
  focus-trap, возврат фокуса, `inert` контента, Esc, клик по backdrop),
  SVG-плейсхолдер при ошибке загрузки превью (`page.route` abort),
  длинное имя без пробелов не даёт горизонтального скролла, скелетоны
  совпадают с загруженной карточкой по размеру (без layout shift),
  слот превью держит 16:10 с картинкой и без.
- `design-a11y.spec.ts` → `axe: library shell (3c.7b-2)`: axe 0 serious/
  critical для библиотеки со всеми статусами, для состояния ошибки списка
  и для открытого мобильного drawer (role=dialog).
- `design-screenshots.spec.ts` → `3c7b2: library shell — empty, all
  statuses, error, drawer`: каdro 3c7b2-library-{empty,models,error}-desktop
  (1280×800) и 3c7b2-library-{models,drawer-open}-mobile (390×844).
- `upload.spec.ts`: локейторы имён карточек приведены к `getByRole(
  'heading', …)` (SVG-плейсхолдер дублирует имя), счёт «Готово» в очереди
  ограничен регионом «Загрузка моделей» (карточки теперь несут бейдж
  Ready). Assertions по-прежнему проверяют то же поведение.

`setModelStatusDb` (helpers.ts) определяет стенд по схеме `E2E_BASE_URL`:
`https://` → проект `3dpaint-e2e-https` (+ `compose.https.yml`, профиль
`https`), иначе → `3dpaint-e2e`.
