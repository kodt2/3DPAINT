# ADR 0019: Models Service — бывший монолит: in-place переименование и перевод на .NET 10 (шаг 5.0)

- **Статус:** принято (2026-11-28, шаг 5.0)

## Контекст

После завершения Фазы 4 (шаг 4.3c.2b) `legacy/monolith` — фактически и
есть Model Service из ARCHITECTURE.md: JSON API моделей
(`/api/models/**`, `/api/files/upload`), owner-check в SQL, S3-хранилище
(ADR 0009), EF-миграции, валидация RS256/JWKS (ADR 0007, 0018),
OpenAPI. Razor-интерфейс и legacy-auth-код удалены (ADR 0017, 0018 §15),
таблицы `Users`/`Persons` — тоже (0018 §17). Создавать «новый» Model
Service с нуля и дублировать всё это — бессмысленный риск; практичнее
превратить монолит в Models Service на месте (strangler pattern: граница
уже нарезана, остаётся довести до целевого состояния).

Отдельные решения, требующие фиксации:

1. **Где и как.** Каталог `legacy/` по смыслу больше не «legacy» — сервис
   живой. Имя проекта/сборки `LoginAndReg` историческое (TD из Phase 0:
   «переименовывать только как отдельный осознанный шаг»).
2. **.NET.** ADR 0012 гласит: новые сервисы — .NET 10 (LTS), монолит
   остаётся на .NET 8 «до удаления». Если монолит становится Models
   Service, исключение перестало иметь смысл: три .NET-сервиса на двух
   версиях фреймворка — лишний SDK-образ, лишний набор версий пакетов.
3. **Имена.** `MONOLITH_*` env-переменные и Gateway-ключ
   `Upstream:Monolith` называют сервис словом, которое в целевой
   архитектуре не существует; документация после каждого шага всё
   больше путает «монолит» (история) и Model Service (будущее).

## Решение

### 1. In-place преобразование (не новый сервис)

- `legacy/monolith/` → `services/models/` через `git mv` (история файлов
  сохранена, проверено `git log --follow`). Каталог `legacy/` закрыт;
  шаг-удаление «остатков монолита» из плана Фазы 5 снят — удалять нечего.
- Проект/сборка/namespaces: `LoginAndReg` → `ThreePaint.Models`
  (csproj, sln, Dockerfile, тестовый проект `ThreePaint.Models.Tests`,
  `ModelsAppFactory`).
- Compose: сервис `web` → `models`, `monolith-migrate` →
  `models-migrate`; стенд интеграционных тестов —
  `infra/compose.models-test.yml` (бывш. `compose.monolith-test.yml`),
  его БД/бакеты — `models_test`/`models_mig_test`.
- **Migrations не меняются**: та же сборка, те же имена миграций, схема
  БД не меняется; safety-pin `MODELS_MIGRATE_TARGET` (дефолт
  `20261127001848_UserFilesUserIdToText`) сохранён.

### 2. Перевод Models на .NET 10 (LTS)

- TFM `net10.0`, `TreatWarningsAsErrors` (сборка — 0 предупреждений),
  `Nullable enable`.
- Пакеты — стабильные 10.x той же линейки: JwtBearer 10.0.15,
  EF Core 10.0.15 (Design/Tools), Npgsql.EntityFrameworkCore.PostgreSQL
  10.0.4, System.IdentityModel.Tokens.Jwt 8.23.0; Minio 7.0.0 и
  Swashbuckle.AspNetCore 7.2.0 — без изменений.
- Один SDK-образ для всех .NET-сборок: `DOTNET_SDK_IMG =
  mcr.microsoft.com/dotnet/sdk:10.0` (в Makefile и в Dockerfile'ах).
  Корневой `global.json` = `10.0.404` (хостовые сборки);
  `services/gateway/global.json` удалён — различий с корнем не осталось,
  в Docker pin — тег образа.
- АDR 0012 читается так: **все** .NET-сервисы (Models, Auth, Gateway) на
  .NET 10 LTS; исключение для монолита снято.

### 3. Координированное переименование имён

Один коммит, без изменения поведения:

- `MONOLITH_JWKS_URL` / `MONOLITH_JWKS_REQUIRE_HTTPS` /
  `MONOLITH_JWKS_REFRESH_THROTTLE_SECONDS` → `MODELS_JWKS_*`
  (compose, `.env.example`; код Models читает config-ключи `Jwks:*`,
  имя env-переменной не входит в код).
- `MONOLITH_MIGRATE_TARGET` → `MODELS_MIGRATE_TARGET`.
- Gateway: ключ конфига `Upstream:Monolith` → `Upstream:Models`,
  YARP cluster/route `monolith` → `models`.
- E2E-стенды: `E2E_WEB_PORT` → `E2E_MODELS_PORT`
  (`E2E_SHORT_MODELS_PORT`, `E2E_HTTPS_MODELS_PORT`),
  `E2E_MONOLITH_URL` → `E2E_MODELS_URL`.
- Комментарии/логи/названия в коде: живые ссылки говорят «Models
  Service»; исторические ADR (0001–0018) и записи о прошлых шагах не
  переписываются.

### 4. Rollback

Тег `pre-models-rename` (создан на `main` до начала шага). Откат —
`git reset --hard`/checkout тега + `make up`; БД и S3 не затронуты
схемными изменениями, поэтому откат не требует восстановления данных.

## Последствия

- Все .NET-сервисы на одной версии фреймворка: один SDK-образ, одна
  линейка пакетов, `make test` без разброса версий.
- Имена в конфиге, логах и документации совпадают с целевой
  архитектурой; «монолит» — только в исторических записях.
- Поведение API не изменилось (все E2E-сценарии — те же); изменение —
  инфраструктурное.
- Дальнейшие шаги Фазы 5 (5.1–5.4) работают уже в `services/models`
  под именем Models Service: сущность `Model` + статус-машина (5.1),
  presigned-загрузка (5.2), статусы/события/processing (5.3),
  JWT-валидация на Gateway (5.4, TD-31).
- Риск: rename затронул compose/env/Gateway — компенсируется полным
  прогоном валидации (make test / test-auth / e2e / e2e-short /
  e2e-https / check-prod + live smoke) и тегом отката.
