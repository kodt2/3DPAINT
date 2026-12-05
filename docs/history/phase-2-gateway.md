# Фаза 2: Gateway (YARP) и шаг 2.1 (.NET 10)

> Исторические отчёты по шагам, вынесенные из `IMPLEMENTATION_PLAN.md` (компактирование 2026-12-03).
> Архив: не обновляется. Актуальное состояние — `docs/CURRENT_STATE.md`, план и открытые задачи — `IMPLEMENTATION_PLAN.md`.

---

## Отчёт: Фаза 2 (2026-11-22)

**Ветка:** `step/2-gateway` (создана из `main` после слияния Фазы 1).

### Что сделано
- Новый сервис `services/gateway` (ASP.NET Core 8 + YARP 2.2.0, Serilog):
  - маршрут `/{**catch-all}` → монолит (`Upstream:Monolith`, в dev `http://web:8080`);
  - `CorrelationIdMiddleware`: входящий `X-Correlation-Id` (≤128 печатных ASCII) пробрасывается, иначе генерируется (GUID без дефисов); пишется в заголовок **запроса** (идёт в апстрим), в ответ и в log-context;
  - трансформы YARP: `RequestHeaderOriginalHost` (оригинальный Host доходит до монолита) + `X-Forwarded` = For/Host/Proto;
  - протокол к апстриму зафиксирован HTTP/1.1 (`ForwarderRequestConfig.Version`) — по умолчанию YARP шлёт h2c prior-knowledge, а монолит слушает 1.1;
  - `/health/live` (не зависит от апстрима) и `/health/ready` (HTTP-проба монолита, таймаут 2 с);
  - лимиты: `MaxUploadBytes` (по умолчанию 100 МБ, из env) → Kestrel `MaxRequestBodySize` + лимит маршрута YARP; `MinRequestBodyDataRate` 10 Б/с (не обрывать медленную, но живую загрузку); `ActivityTimeout` 10 мин на кластере.
- `infra/compose.yml`: сервис `gateway` — единственный с опубликованным портом `127.0.0.1:${WEB_PORT:-8080}:8080`; порт монолита из публикации убран (доступ только внутри `app-network`); `container_name` удалены из всех сервисов; строка подключения монолита к БД — `db` (имя сервиса, не контейнера).
- `infra/env/.env.example`: `MAX_UPLOAD_BYTES=104857600`.
- `Makefile`: `make test` = сборка монолита + тесты Gateway в контейнере SDK (SDK на хосте не нужен).
- `README.md`: структура и публичный вход через Gateway.
- Тесты `services/gateway/tests` (xUnit, WebApplicationFactory + Kestrel-стаб апстрима), 6 штук:
  1. запрос доходит до апстрима, correlation-id сгенерирован и дошёл до апстрима (оригинальный Host сохранён);
  2. `X-Forwarded-Host`/`X-Forwarded-Proto` добавляются для апстрима;
  3. входящий `X-Correlation-Id` пробрасывается в ответ и до апстрима;
  4. `/health/live` → 200;
  5. `/health/ready` → 200 при живом апстриме;
  6. `/health/ready` → 503 при недоступном апстриме.

### Что проверено (команды → результат)
- `make test` → сборка монолита 0 ошибок; **6/6 тестов пройдено**.
- `make down && make up` с нуля → все 4 контейнера Up; `GET /health/live` 200, `GET /health/ready` 200, `GET /` 200.
- Чек-лист `docs/CURRENT_STATE.md` через `http://127.0.0.1:18080` (локальный `WEB_PORT=18080`): `GET /` 200; регистрация 200, дубликат 409; логин неверный 401 / верный 200 + cookie; `/` с cookie 200; `GET /api/files` 200; загрузка GLB 200 (+presigned URL), presigned PUT из docker-сети 200, файл виден в `/api/files`; `.exe` 400.
- Cookie-аутентификация, формы (antiforgery не принудительно проверяется монолитом), редиректы и JS-клиент работают через прокси без изменений кода монолита.
- Correlation-id: входящий `phase2-final` вернулся в ответе и в логах Gateway; без заголовка — сгенерированный 32-символьный id в ответе и логах.
- Загрузка 5 МБ GLB → 200; загрузка 105 МБ → **413** (лимит 100 МБ действует); медленный upload не рвётся (`MinRequestBodyDataRate`).
- Прямой доступ к монолиту с хоста закрыт: опубликованных портов у `web` нет (`docker inspect` → `8080/tcp: null`); на хост-порту 8080 отвечает посторонний `llama-server` (документировано в baseline), не монолит.
- `ready` с остановленным монолитом → 503, `live` → 200; после перезапуска монолита `ready` → 200.

### Что не сделано
- **TD-3 не чинится** (по указанию): presigned URL по-прежнему содержит внутренний hostname `storage:9000` — из хоста файл по ссылке не скачать, из docker-сети работает. Поведение неизменно.
- WebSocket отдельно не проверялся: в текущем UI их нет; YARP проксирует WS по умолчанию, на Фазе 3 (realtime) проверим по факту.
- Rate limiting, JWT-проверки на gateway — не в этой фазе (Фазы 4).

### Риски / замечания
- `UseForwardedHeaders` включён на Gateway (dev — он же edge); в проде за ним может стоять LB — поведение заголовков при этом корректнее, не хуже.
- `X-Forwarded-*` теперь приходят в монолит; монолит их не использует (он строит URL из Host), конфликтов нет.
- Один стек за раз: `container_name` удалены, имя проекта `infra` — два одновременных клона всё равно конфликтуют по портам/томам (не регресс: так было и до Фазы 2).

### Вопросы к человеку
- Подтвердить Фазу 2 и слить `step/2-gateway` в `main` (как Фаза 1). → **Слито человеком (2026-11-22).**
- Фаза 3 не начинается без команды.

---


---

## Отчёт: Шаг 2.1 — Gateway на .NET 10 (2026-11-22)

**Ветка:** `step/2.1-dotnet10` (из `main`).

### Что сделано
- `services/gateway` → **net10.0**, YARP 2.2.0 → **2.3.0** (текущий стабильный; API-совместим, поправил комментарий про `Version` — `ForwarderRequestConfig.Version` это `System.Version`);
- тесты → net10.0: `Microsoft.AspNetCore.Mvc.Testing 10.0.15`, `Microsoft.NET.Test.Sdk 18.12.0`, xUnit без изменений;
- `services/gateway/Dockerfile`: сборка `mcr.microsoft.com/dotnet/sdk:10.0`, рантайм `mcr.microsoft.com/dotnet/aspnet:10.0` (теги зафиксированы);
- **`services/gateway/global.json`** (SDK 10.0.404, `rollForward: latestFeature`) — корневой `global.json` (8.0.100) остаётся для монолита; dotnet берёт ближайший `global.json`, так что монолит собирается 8.0, а gateway — 10.0. **Решение принято мной без явного подтверждения человека** (канал запроса в этой сессии недоступен) — просить подтвердить в отчёте.
- `Makefile`: `make test` использует два SDK-образа (`DOTNET_SDK_8_IMG` для монолита, `DOTNET_SDK_10_IMG` для gateway);
- `AGENTS.md` §4: новые сервисы — .NET 10 LTS; монолит — .NET 8 до вывода;
- ADR 0012: «Новые сервисы — .NET 10 LTS».
- **`legacy/monolith` не тронут** (net8.0, глобальный 8.0.100).

### Что проверено
- `make test` → сборка монолита (SDK 8) 0 ошибок; gateway-тесты (SDK 10): **6/6 пройдено** (net10.0 + YARP 2.3.0).
- `make down && make up` → 4 контейнера Up; `/health/live` 200, `/health/ready` 200, `GET /` 200.
- Чек-лист через Gateway (`127.0.0.1:18080`): регистрация 200, логин 200+cookie, `GET /` с cookie 200, upload GLB 200, correlation-id (входящий и сгенерированный) — OK.

### Вопросы к человеку
- Подтвердить решение про отдельный `services/gateway/global.json` (вариант A из обсуждения) или заменить на другой подход (например, убрать корневой `global.json`).
- Подтвердить шаг 2.1 и слить `step/2.1-dotnet10`.

---


---


---

## Исходные (детальные) чек-листы фаз, заменённые компактной версией в `IMPLEMENTATION_PLAN.md`

## Фаза 2. Gateway перед монолитом

**Цель:** весь трафик идёт через YARP; монолит пока обслуживает всё.

- [x] Создать `services/gateway` (ASP.NET Core + YARP).
- [x] Конфигурация маршрутов: `/{**catch-all}` → монолит. Заголовки `X-Forwarded-*`, поддержка WebSocket. (WebSocket: проксирует YARP по умолчанию; в v1 WebSocket в UI нет — см. отчёт Фазы 2.)
- [x] Middleware: генерация/проброс `X-Correlation-Id`, структурированное логирование (Serilog). Correlation-id пишется в заголовок запроса (идёт в апстрим), в ответ и в лог-контекст.
- [x] `/health/live`, `/health/ready` (ready проверяет доступность монолита; live не зависит от апстрима).
- [x] Добавить gateway в `infra/compose.yml`; публичным портом сделать `8080`, порт монолита убрать из публикации (оставить во внутренней сети). `container_name` удалены из compose; публичный порт — только gateway `127.0.0.1:${WEB_PORT:-8080}:8080`.
- [x] Проверить, что cookie-аутентификация монолита и формы работают через прокси (redirect URL, antiforgery, HTTPS-схема). Cookie-авторизация, antiforgery и редиректы работают через прокси; оригинальный Host пробрасывается (`RequestHeaderOriginalHost`), `X-Forwarded-For/Host/Proto` добавляются.
- [x] Минимальные тесты: интеграционный тест «запрос доходит до апстрима с correlation-id». 6 тестов (correlation-id generated/passthrough + forwarded-headers, live/ready up/ready down) — `make test`.
- [x] (Доп. из задачи) Не резать загрузки до 100 МБ: `MaxUploadBytes` (Kestrel `MaxRequestBodySize` + YARP route limit), `MinRequestBodyDataRate`, `ActivityTimeout` 10 мин; входящий `X-Correlation-Id` пробрасывается, отсутствующий генерируется, возвращается в ответе и логируется в Gateway.
- [x] (Доп. из задачи) TD-3 (presigned URL с внутренним hostname) **не чинится** в этой фазе — поведение не меняется, фиксируется в отчёте.

**Готово, когда:** все сценарии чек-листа проходят через `http://localhost:8080`; прямой доступ к монолиту снаружи закрыт.
**Откат:** вернуть публикацию порта монолита.

---

---

