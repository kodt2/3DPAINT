# ADR 0020: целевая сущность Models: preserving-миграция UserFiles → Models и статус-машина (шаг 5.1)

- **Статус:** принято (2026-11-29, шаг 5.1)

## Контекст

ARCHITECTURE.md §4.2 описывает целевое состояние Model Service: сущность
`Model` со статусами жизненного цикла (`Pending → Uploaded → Processing →
Ready`, ветка `Failed`), метаданными (`name`, `bounding_box`, `has_uv`,
`face_count`, `vertex_count`) и индексными стратегиями
(`(owner_id, created_at DESC)` для списка библиотеки, `(status)` для
фоновых сканов). Состояние БД после 4.3c.2b — плоская таблица
`UserFiles` («файл как запись»): `user_id` (text), `file_name`,
`storage_path`, `thumbnail_path?`, `file_size`, `created_at`.

Ограничения шага 5.1:

1. Система остаётся рабочей после шага (AGENTS.md §2.2): существующие
   строки и файлы в S3 не теряются, старые имена API-полей сохраняются.
2. Миграция **адаптирует существующую таблицу**, а не создаёт новую
   (критерий готовности плана).
3. Переходы статусов описаны в одном месте; недопустимый переход —
   ошибка.

## Решение

### 1. Preserving-миграция (не «drop and recreate»)

EF scaffolding сгенерировал «удали таблицу и пересоздай» — отклонено:
это потеря данных на любом реальном датасете. Миграция
`20261129005535_ModelsTargetEntity` написана вручную:

1. `ALTER TABLE "UserFiles" RENAME TO "Models"` (metadata-only,
   мгновенно).
2. Переименование уцелевших колонок: `user_id → owner_id`,
   `file_name → original_file_name`, `storage_path →
   original_object_key`, `thumbnail_path → preview_object_key`,
   `file_size → size_bytes`.
3. Новые колонки добавляются **nullable**: `name`, `glb_object_key`,
   `preview_object_key` (уже была), `bounding_box` (jsonb), `has_uv`,
   `face_count`, `vertex_count`, `description`, `content_type`,
   `status`, `failure_code`, `failure_reason`, `updated_at`.
4. Бэкилл существующих строк (каждая — завершённая v1-загрузка,
   legacy-флоу был атомарным — строка появлялась только после записи
   байтов в S3):
   `status = 'Ready'`, `name = original_file_name`,
   `glb_object_key = original_object_key`,
   `content_type = 'application/octet-stream'`,
   `updated_at = created_at`.
5. Затягивание NOT NULL: `name`, `status`, `content_type`, `updated_at`.
6. Индексы: Postgres не переименовывает зависимые индексы вместе с
   таблицей/колонками — старые (`IX_UserFiles_*`) удаляются, создаются
   `IX_Models_owner_id_original_file_name` (unique),
   `IX_Models_owner_id_created_at` (DESC по `created_at`),
   `IX_Models_status`.

`Down()` обратим (обратный порядок: индексы → новые колонки →
переименования): теряются только данные, появившиеся после миграции
(бэкилл `name`/`status` и изменения статусов), оригинальные legacy-
значения живут в переименованных колонках.

### 2. Статус-машина

- `ModelStatus` — 5 состояний; `ModelStatusMachine` — единственная
  точка контроля переходов (словарь разрешённых пар из диаграммы
  ARCHITECTURE.md §4.2): `Pending→Uploaded`, `Pending→Failed`,
  `Uploaded→Processing`, `Uploaded→Failed`, `Processing→Ready`,
  `Processing→Failed`. `Ready` — терминальное.
- Недопустимый переход — `InvalidModelStatusTransitionException`.
- `MoveTo`: переход в `Failed` требует непустой `FailureReason`
  (иначе `ArgumentException`, состояние не меняется); выход из
  `Failed` очищает `FailureReason`; `UpdatedAt` обновляется на каждом
  переходе.
- v1 (этот шаг): загрузка идёт **напрямую в `Ready`** — событий и
  processing-пайплайна пока нет (это шаги 5.2–5.3); статус-машина
  готова к ним.

### 3. API: аддитивное расширение

- `ModelDto`/`ModelDetailDto` получают `status`, `hasUv`,
  `failureReason`; старые поля (`id`, `name`, `sizeBytes`,
  `createdAt`, `thumbnailUrl`, `downloadUrl`) не удаляются — контракт
  растёт, не ломается.
- Frontend: `schema.ts` перегенерирован из OpenAPI; карточка библиотеки
  показывает бейдж статуса только для статусов ≠ `Ready` (v1-модели —
  без бейджа); неизвестный (будущий) статус выводится как есть, чтобы
  новое состояние backend'а не скрывалось.

### 4. Safety-pin миграций

`MODELS_MIGRATE_TARGET` (compose + `.env.example`):
`20261127001848_UserFilesUserIdToText` →
`20261129005535_ModelsTargetEntity`. Код сервиса работает только со
схемой 5.1, поэтому и свежая БД, и существующая получают цепочку до
этой головы; промежуточных схем между ними не существует.

### 5. Инструменты и тесты

- `orphan-cleanup.py` / `test-orphan-cleanup.sh` переведены на новую
  схему (`Models`, `owner_id`, `original_object_key`,
  `preview_object_key`, `original_file_name`).
- `ModelStatusMachineTests`: полная матрица 5×5 (6 разрешённых /
  19 запрещённых пар) + поведение `MoveTo` (reason для `Failed`,
  очистка reason, неизменность состояния при ошибке).
- `ModelAdaptationTests`: проигрывание цепочки до pre-5.1 на
  одноразовой БД, seed legacy-строк (числовой owner + thumbnail,
  GUID-owner без thumbnail), применение 5.1: таблица/колонки
  переименованы, строки сохранены, бэкилл корректен, типы
  (`text`/`jsonb`), NOT NULL, индексы, старые имена индексов исчезли.
- `MigrationPreservationTests` (4.3a) обновлён: финальная проверка
  читает `Models`/`owner_id` (цепочка теперь доходит до 5.1).

## Последствия

- Контракт API аддитивный; старый SPA работает без изменений.
- Существующая БД мигрируется одним набором `ALTER` (данные на месте);
  свежая БД — полной цепочкой.
- Шаги 5.2–5.3 опираются на готовую основу: presigned-загрузка будет
  создавать `Model` со статусом `Pending`, processing — двигать
  статусы через ту же машину.
- Риск: миграция трогает живую таблицу. Митигация: `ModelAdaptationTests`
  на одноразовой БД, обратимый `Down()`, бэкап перед применением
  (TD-33 — единый сценарий отката до прод-деплоя).

## Послесловие (шаг 5.2, 2026-11-30: замечания человека к 5.1)

1. **Индекс `(owner_id, original_file_name)` — теперь НЕ-уникальный**
   (решение человека, 2026-11-30). Дубликаты имён файлов разрешены: ключ
   объекта строится из `{ownerId}/{modelId}/original/{имя}`, поэтому имя
   файла декоративно и уникальность в БД не нужна. Миграция
   `20261129044554_ModelsFileNameIndexNonUnique` (шаг 5.2) удаляет
   уникальный индекс и создаёт обычный; `Down()` обратим. Код v1-загрузки
   по-прежнему дедуплицирует имена в коде («имя (1)»-суффикс) ради
   читабельности библиотеки — без опоры на уникальность БД.
2. **Точная формулировка отката 5.1.** Откат шага 5.1 — `git revert`
   коммитов ветки `step/5-1-model-data` **плюс** `Down()` миграции
   `20261129005535_ModelsTargetEntity` (обратим; см. выше). Не `git
   reset`: история не переписывается (AGENTS.md §10, правило человека).
   То же для 5.2: `git revert` + `Down()` миграции
   `ModelsFileNameIndexNonUnique`.
