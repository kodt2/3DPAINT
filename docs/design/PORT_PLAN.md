# PORT_PLAN.md — план переноса старого дизайна в SPA (для шага 3c.7b)

> Документ — **спецификация** для 3c.7b. В 3c.7a код SPA не изменялся.
> Правило приоритета: при конфликте значения старого дизайна и палитры ТЗ 3c.6
> **выигрывает старый дизайн** (решение человека). Все конфликты — в §2.

## Статус (3c.7b)

| Подшаг | Этапы | Статус |
|--------|-------|--------|
| 3c.7b-1 (ветка `step/3c7b1-tokens-auth`) | P1, P2, P3 | **Выполнен** (2026-12-02) |
| 3c.7b-2 (ветка `step/3c7b2-library-shell`) | P4, P5 | **Выполнен** (2026-12-03) |
| 3c.7b-3 (ветка `step/3c7b3-upload-drawer`) | P6 | **Выполнен** (2026-12-09, не слит в `main`) |
| 3c.7b-4 | P7 (+ P8-проверки) | **Выполнен** (`step/3c7b4-auth-scene`) — см. §4.2 |

Отклонения от спецификации, принятые в 3c.7b-1 (решения Q1–Q5, 2026-12-01):

- **Один экран вместо двух страниц** (Q5a): `LoginPage.tsx`/`RegisterPage.tsx`
  заменены одним `features/auth/AuthPage.tsx` — две «границы» (faces) одной
  glass-карты с 3D-flip; маршруты `/login` и `/register` сохранены, flip меняет
  адрес через `history.pushState`, `back` разворачивает карту. Механика flip
  описана в `docs/design/FLIP_PROTOTYPE.md` (crossfade-замена из §3 отменена:
  ТЗ 3c.7b-1 требует flip с `inert` + синхронизацией адреса).
- **Токены** (P1): вместо глобальной перезаписи токенов 3c.6 (§2.1) введены
  скоупированные переменные `--auth-*` в `tokens.css` — остальные экраны SPA
  не меняются до P4. `--font-display` → Inter (Q3b), `@fontsource/montserrat`
  удалён из зависимостей.
- **Social-кнопки** (Q2): G/GH/D перенесены как **неактивные** кнопки с
  бейджем «Скоро» (`aria-disabled`/`disabled`, вне Tab-порядка) — вариант
  «декор без действия» реализован без a11y-риска (кнопки честно отключены).
- **P7 заблокирован до 3c.7b-4**: Q1 закрыт — `auth-object.glb` проектный
  ассет, использование подтверждено владельцем (реестр в `ASSETS.md`);
  оптимизация ≤ ~300 KB выполняется в 3c.7b-4.

Отклонения/уточнения, принятые в 3c.7b-2:

- **Глобальные токены заменены значениями legacy** (§2, «ТЗ → старый»):
  `--text #F1F4FF`, `--text-muted #9CA4BC`, `--glass-border
  rgba(255,255,255,0.11)`, `--danger #FF7B9F`, `--success #7CF4CA`,
  `--bg-gradient` (единый radial `#171726 → --bg` вместо двух свечений 3c.6).
  Совпавшие `--auth-*` 3c.7b-1 слиты в глобальные; auth-экран визуально не
  изменился (кадры перегенерированы и сопоставлены). Итоговая таблица
  токенов/контраста — ADR 0022 «Поправка (3c.7b-2)».
- **Sidebar без collapse** (P4): свёрнутый режим legacy опирается на
  `font-size: 0`-хак (DISCREPANCIES #24) и в ТЗ 3c.7b-2 запрещён — не
  переносится. Навигация — только реальные пункты («Библиотека»);
  мёртвые пункты legacy («Ассеты», «Рендеры», «Настройки» и трекер
  порядка) не переносятся (DISCREPANCIES #4/#23). Topbar legacy
  («Premium Dark Asset Hub» + мёртвые кнопки) не переносится;
  кнопка загрузки остаётся в `UploadPanel` (редизайн — 3c.7b-3).
- **Mobile ≤768px**: sidebar — slide-in drawer (hamburger, focus trap,
  Esc/outside/route-change, возврат фокуса, `inert` на основном
  содержимом, `role=dialog`+`aria-modal` только в мобильном режиме).
- **Бейджи статусов** (P5): все 5 статусов показываются (в legacy бейдж
  был только у Ready: «Ready for Print»); текст — новый UI (3c.2), стиль —
  legacy-badge; контрасты всех бейджей ≥ 6.6:1 (ADR 0022, поправка).

## 1. Порядок переноса экранов

| Этап | Что | Зависимости | Оценка |
|------|-----|-------------|--------|
| P1 | Дизайн-токены: токены старого дизайна в `frontend/src/styles/tokens.css` (§2), базовые стили glass-панелей/кнопок/инпутов в `index.css` | — | S |
| P2 | Экран входа: split-layout 60/40, бренд + hero, табы, floating labels, shimmer-кнопки, status-стили (без 3D — с fallback-фоном) | P1 | M |
| P3 | Экран регистрации: табы + валидация (тексты/поведение нового UI сохраняются) | P2 | S |
| P4 | Каркас библиотеки: sidebar (профиль, nav, collapse), topbar-блок, glass-панели | P1 | M | ✅ 3c.7b-2 |
| P5 | Карточка модели: стиль превью/имени/бейджей старого, skeleton/placeholder в стиле старого, слот `<img alt>` под превью Фазы 6 | P4 | M | ✅ 3c.7b-2 |
| P6 | Upload: очередь на уровне страницы, drawer (справа/bottom-sheet), drop-zone + глобальный DnD-оверлей, pipeline-визуализация 4 стадий (задел под «Обработка») | P4 | M | ✅ 3c.7b-3 |
| P7 | 3D-сцена входа: lazy-чанк + fallback + оптимизированный GLB + менеджер качества | P2 | L | ✅ 3c.7b-4 |
| P8 | Финал: скриншоты 1280/390 (все состояния), axe, E2E, отчёт о размере бандла | P2–P7 | S | ✅ 3c.7b-4 (бандл: см. §5) |

Порядок мотивирован: сначала токены (иначе каждый этап будет с «чужой» палитрой),
затем auth (самый контрастный с новым), затем библиотека, 3D — последним (самое
рискованное, изолируется в lazy-чанк и может откатиться отдельно).

## 2. Токены: маппинг на `frontend/src/styles/tokens.css`

### 2.1 Конфликты (token: ТЗ 3c.6 → old)

| token | ТЗ 3c.6 (текущий) | old (приоритет) | Примечание |
|-------|-------------------|-----------------|------------|
| `--glass` | `rgba(23, 23, 31, 0.55)` | `rgba(18, 20, 30, 0.46)` (auth) / `rgba(255,255,255,0.04)` (dashboard) | Две поверхности старого UI; вводим `--glass-card` (auth) и `--glass-panel` (dashboard), `--glass` не трогаем |
| `--glass-border` | `rgba(192, 132, 252, 0.16)` | `rgba(255, 255, 255, 0.11)` (auth) / `0.10` (dashboard) | `--glass-border` → `rgba(255,255,255,0.11)`; `--glass-border-strong` → `rgba(255,255,255,0.18)` |
| `--glass-blur` | `24px` | `18px` (auth-card) / `24px` (панели) | `--glass-blur-card: 18px`, `--glass-blur: 24px` (без изменений) |
| `--radius-lg` | `1rem` (16px) | `24px` (auth-card) | `--radius-card: 1.5rem`; `--radius-lg` → `1rem` для остальных (без изменений) |
| `--shadow-panel` | `0 12px 40px rgba(4, 4, 10, 0.45)` | `inset 0 1px 0 rgba(255,255,255,.08), 0 22px 44px rgba(0,0,0,.3)` | dashboard-панели; для auth-card — `--shadow-card: 0 35px 90px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,255,255,.08)` |
| `--accent` (кнопка) | плоский `#8a2be2` | `linear-gradient(135deg, #6a1ed0, #8a2be2)` (primary) / `#6d1ddd → #8a2be2` (dashboard) | `--accent-gradient`; cyan-кнопки — `--accent-cyan-gradient: linear-gradient(135deg, #0095b8, #00f0ff)` |
| `--danger` | `#fb7185` | `#ff7b9f` (status auth) / `#ff8e9f` (validation) | `--danger: #ff7b9f` (контраст 7.9:1 — AA ок); `--danger-soft` пересчитать |
| `--success` | `#34d399` | `#7cf4ca` (status) / `#84ffd2` (badge/ok) | `--success: #7cf4ca` (14.5:1); `--success-bright: #84ffd2` для бейджей |
| `--text-muted` | `#9aa3bc` | `#9ca4bc` (dashboard) / `#97a0bb` (auth) | Унифицируем в `#9ca4bc` (7.8:1 — AA ок); отклонение от auth-значения зафиксировано |
| `--font-display` | `Montserrat` | Inter только | **Закрыт (Q3, 2026-12-01): Inter**, Montserrat удалён из проекта (3c.7b-1) |

Без конфликтов (совпадают): `--bg: #0d0d12`, `--accent: #8a2be2`, `--secondary: #00f0ff`,
`--text: #f1f4ff` (старый `--text-main`), фоновые radial-градиенты (унифицируем по
старому auth: `radial-gradient(80% 120% at 10% 0%, #171726 0%, var(--bg) 55%)`).

### 2.2 Контраст старых цветов (проверено, все ≥ 4.5:1 на `#0D0D12`)

| Цвет | Назначение | Контраст |
|------|-----------|----------|
| `#9ca4bc` | muted-текст | 7.80 |
| `#cbd6ff` | floated label (focus/заполнено) | 13.48 |
| `#ff7b9f` | status error | 7.92 |
| `#7cf4ca` | status success | 14.45 |
| `#84ffd2` | badge ready / validation ok | 15.89 |
| `#ff8e9f` | validation error | 8.88 |
| `#00f0ff` | cyan-акценты | 13.76 |

**Отклонений WCAG AA нет** — старые цвета проходят как есть, корректировать не
приходится.

## 3. React-компоненты: создать / изменить

| Компонент | Действие | Что из старого дизайна |
|-----------|----------|------------------------|
| `frontend/src/styles/tokens.css` | изменить | §2.1 |
| `frontend/src/index.css` | изменить | glass-поверхности, кнопки-градиенты + shimmer, floating labels, hero-текст, neon-лампы, drawer/drop-zone, pipeline, sidebar, карточки |
| `features/auth/AuthPage.tsx` | **создать** (3c.7b-1; план AuthLayout/AuthTabs/HeroText отменён) | ОДИН экран (Q5a): split-layout 60/40, бренд + hero, гласс-карта с двумя гранями (login/register) и 3D-flip, синхронизация с адресом (`/login`/`/register`), floating labels, shimmer-кнопки; `LoginPage.tsx`/`RegisterPage.tsx` удалены; hero-текст статичный (сторона задаётся маршрутом) |
| `features/auth/auth.css` | **создать** (3c.7b-1) | скоуп-стили auth-экрана: flip, грань, подложки, shimmer, floating labels, «Скоро» — `index.css` не раздувать |
| `features/library/Sidebar.tsx` | **создать** | sidebar: toggle, профиль (локальный SVG-аватар + status-dot), nav «Моя библиотека» (active); мёртвые пункты и order-tracker **не переносить** |
| `features/library/LibraryPage.tsx` | изменить | каркас grid-обёртки под sidebar; **список/пагинация/delete/статусы — без изменений** |
| `features/library/LibraryCard.tsx` (вынести из LibraryPage) | вынести + изменить | стиль превью/имени/бейджей; слот `<img alt>` под превью Фазы 6 (уже есть ModelPreview — стилизуем) |
| `features/upload/UploadPanel.tsx` | изменить | drop-zone-стиль + drag&drop-обработчики (события уже есть: `dragOver`), pipeline-шаги как визуальный слой (aria-live списка очереди сохраняется) |
| `features/auth/AuthScene.tsx` (P7) | **создать** (lazy) | 3D-сцена входа, §4 |
| `e2e/design-*.spec.ts` | изменить | новые состояния: flip (прямой заход без анимации, переворот→адрес, «Назад», `inert` на скрытой грани, reduced-motion; 3c.7b-1 — `e2e/auth-flip.spec.ts`), drop-zone, pipeline, sidebar-collapsed, reduced-motion |
| `docs/screenshots/` | перегенерировать | канонические `3c6-*.png` сохраняют имена (эталон = актуальный дизайн; `make screenshots`); 3c.7b-1 добавляет кадр середины переворота `3c6-login-flip-mid-desktop` (1280×800) |

**Не трогаем** (принято человеком / не в раме): `features/viewer/*` (viewer),
`features/notfound/*`, `api/*`, `lib/*`, роутинг, тексты пользователей (кроме
визуальных подписей, отсутствующих в новом UI: hero, «Загрузить файлы» — только
где уже есть эквивалент).

## 4. 3D-сцена входа (P7) — подход в новых ограничениях

**Актив**: `wwwroot/models/auth-object.glb` из git-истории (blob
`4a69d0162ee525c032e96f814683d19fb498d9a7`, см. `ASSETS.md`), 2 меша, 1
PBR-материал, 4 PNG-текстуры (baseColor/occlusion/emissive/normal), 3.7 MB.
**Q1 закрыт (2026-12-01): ассет проектный, использование подтверждено
владельцем** — P7 стартует в 3c.7b-4 после оптимизации ≤ ~300 KB.

**Оптимизация** (dev-скрипт, `gltf-transform`, не в рантайме):
- текстуры: PNG → KTX2 (BasisU) или WebP, 1024px;
- геометрия: meshopt (+ draco для вершин);
- `gltf-transform optimize` target ≤ **300 KB**;
- декодеры Draco/Meshopt/KTX2 уже подтягиваются в frontend (hooks `sync-decoders`),
  внешние запросы не нужны.

**Интеграция** (все ограничения ТЗ):
1. **Lazy-чанк**: `AuthScene` — отдельный `React.lazy` + `import()`, не в `index`,
   не в viewer-чанке (viewer не трогается); three.js — общий vendor-чанк,
   загружаемый только при заходе на auth/viewer-маршруты.
2. **Fallback без WebGL**: проверка `WebGLRenderingContext` — при отсутствии
   статический PNG-рендер модели (сгенерирован offline тем же gltf-transform/
   headless-рендером, один кадр сценария «login») поверх градиента.
3. **prefers-reduced-motion**: live-сцена не стартует, показывается статичный
   fallback; parallax/blur-пульс отключены.
4. **document.hidden**: пауза `requestAnimationFrame` (как в legacy) + `visibilitychange`.
5. **DPR**: `Math.min(devicePixelRatio, 2)`.
6. **Unmount**: `cancelAnimationFrame`, dispose геометрий/материалов/рендерера,
   удаление canvas, отписка от событий (исправление legacy-бага `stopScene`).
7. **Узкие экраны (≤768px)**: live-сцена **по умолчанию** + адаптивный
   менеджер качества (Q2, пересмотрено 2026-12-01) — полная спецификация §4.1.
8. **Без внешних запросов**: GLB — локальный ассет `frontend/public/models/`.
9. **Сцена не под blur-слоями** и не под viewer-canvas (viewer другой маршрут).
10. Режимы (login/register N полей) — портируются из `syncVisualProgress`;
    при reduced-motion — один статичный режим.

### 4.1 Адаптивный менеджер качества (Q2, пересмотрено; реализуется в 3c.7b-4)

Решение человека (2026-12-01): на ≤768px 3D-сцена живая **по умолчанию**, качество
адаптируется сигналами. Менеджер — чистая машина состояний с подставляемыми
часами и источником FPS (обязательное требование: unit-тесты на подменяемых
часах/FPS, без браузера).

**Цепочка состояний**: `full` (DPR = min(devicePixelRatio, 2)) → `degraded`
(DPR = 1) → `static` (статичный fallback, до конца сессии). Переход в `static`
безоткатный (нет «мигания»); к live — только новым сеансом.

**Сигналы и пороги** (первоначальные константы; единственное место —
`frontend/src/features/auth/scene-quality.ts`, создаётся в 3c.7b-4):

| Сигнал | Условие | Действие |
|--------|---------|----------|
| FPS-монитор (primary, есть во всех браузерах) | после прогрева ~1 с, скользящее среднее ~2 с | < 40 fps → `degraded` (DPR 1); < 24 fps → `static` до конца сессии |
| `navigator.getBattery()` (Chromium-only) | `level ≤ 0.15 && !charging` | `static` до конца сессии; подписка на `levelchange`/`chargingchange` |
| `navigator.connection.saveData` | `true` | `degraded` (DPR 1) |
| `prefers-reduced-motion: reduce` | включён (и `change`) | `static`, live-сцена не стартует (п.3 §4) |
| `document.hidden` | `true` | пауза rAF-рендера и FPS-счёта; при `false` — возобновление, FPS-монитор перезапускает прогрев |
| Тумблер «Эффекты» (UI, 3c.7b-4) | `auto` (по умолчанию) / `on` / `off`; выбор в `localStorage` с try/catch (запись может бросать в private-mode; чтение защищено тем же try/catch), ключ — константа | `on`: авто-даунгрейд отключён, срабатывает только FPS < 24 → `static`; `off`: сразу `static` |

**Проверка по актуальным докам (2026-12-02): есть ли в браузерах прямой API
«режим энергосбережения включён» — НЕТ**:

- W3C Battery Status API (live-спецификация `w3c.github.io/battery`) — только
  `BatteryManager.level/charging/chargingTime/dischargingTime`;
- «Energy Saver Mode» — explainer (issue `w3c/battery#9`, Anssi Kostiainen):
  предлагает `battery.energySavingMode` + `energysavermodechange`; **не вошёл
  в спецификацию и не реализован ни одним браузером**; альтернативы из того же
  explainer (`prefers-energy-saving` media query, HTTP `Save-Energy` client
  hint, `<meta name="battery-savings">`) тоже не реализованы;
- «Chrome Energy Saver» / «Edge Efficiency Mode» — настройки самих браузеров,
  веб-контенту не отдаются.

Следствие: доступные сигналы — только `getBattery` (Chromium) + FPS + `saveData`
+ reduced-motion (таблица выше).

**Ограничения (повторить в ADR 3c.7b-4):**

- Safari/Firefox: `navigator.getBattery` отсутствует — батарея не видна,
  опора на FPS (primary) + `saveData` + reduced-motion. MDN по Battery Status
  API: «Limited availability», не Baseline, только secure context.
- На десктопе без батареи (Chromium) `getBattery()` резолвится `level: 1,
  charging: true` — сигнал не срабатывает, поведение корректное.
- FPS-пороги 40/24 — эвристика: на слабом GPU «< 24» может прийти поздно;
  именно поэтому `static` — безоткатный.
- При `document.hidden` rAF-монитор не работает (браузер режет кадры) —
  рендер и счётчик ставятся на паузу (п.4 §4).
- Менеджер управляет только рендерером сцены (DPR/старт-пауза/статика),
  не вызывает ре-рендеров React-дерева.

## 5. Оценка размера бандла

| Чанк | До (3c.6) | После (оценка) | Прирост |
|------|-----------|----------------|---------|
| index JS | (3c.6 baseline) | +~2–4 KB gzip (React.lazy-обёртки, AuthTabs-стэйт) | ≤ 15 KB ✅ |
| index CSS | 3.52 KB gzip | +~3–5 KB (новые классы, градиенты, shimmer) | — |
| auth-3d JS (lazy, новый) | — | ~15–25 KB gzip (сцена) + общий vendor three.js ~160 KB gzip (уже грузится на viewer) | изолирован ✅ |
| GLB (локальный ассет) | — | ≤ 300 KB (после optimize) | не в JS-бандле ✅ |
| Фallback PNG | — | ~60–120 KB (webp-альтернатива — ~40 KB) | только при отсутствии WebGL |
| Шрифты | self-hosted Inter+Montserrat | Inter только (Q3b: Montserrat удалён в 3c.7b-1; woff2 93.7 kB вместо ~155.7 kB) | ✅ |

Проверка: `npm run build` + `vite-bundle-visualizer`/отчёт — в отчёте 3c.7b.

## 6. Ограничения и гарантии (из ТЗ 3c.7a)

- Поведение, API, тексты пользователей — без изменений (кроме добавления
  визуальных подписей, см. §3).
- Тесты/E2E — проходят; новые состояния покрыты E2E-скриншотами.
- Доступность: axe `0 serious/critical`, AA-контраст (§2.2), видимый focus
  (сохраняем `:focus-visible` нового — лучший из двух), клавиатурная навигация
  (табы ARIA, drawer focus-trap), `prefers-reduced-motion`.
- `backdrop-filter`: лимит blurred-слоёв 3c.6 сохраняется; neon-лампы — обычные
  blur-слои (не backdrop), их ≤ 2; под viewer-canvas blur не добавляется.
- Карточка модели: фиксированная пропорция превью, lazy `<img>`, skeleton,
  placeholder в стиле старого, готовый слот под превью Фазы 6.
- Третий-партиски-ассеты и GLB **не** коммитятся в `wwwroot`-копии; GLB — только
  оптимизированный в `frontend/public/models/` (после Q1).

## 7. Вопросы к человеку

| # | Вопрос | Варианты | Влияние | Ответ (2026-12-01) |
|---|--------|----------|---------|--------------------|
| Q1 | **Лицензия/происхождение `auth-object.glb`** («Spartan_Black_Shader», 3.7 MB, в истории с коммита «all old progress» без атрибуции). Можно ли его использовать в новом SPA? | a) свой/CC0 — переносим; b) коммерческий — покупаем/заменяем; c) неизвестно — заменяем на собственный объект (fallback-икосаэдр legacy как старт) | Блокирует P7 | **a) — проектный ассет, владелец подтвердил использование** (реестр: `ASSETS.md`) |
| Q2 | **3D на мобильных (≤768px)**: live-сцена или статичный fallback? | a) fallback (рекомендация, §4.7); b) live с DPR 1 | perf/батарея | **b) live-сцена по умолчанию** + адаптивный менеджер качества (FPS 40/24, getBattery, saveData, reduced-motion, hidden, тумблер «Эффекты») — спецификация §4.1, реализация 3c.7b-4 |
| Q3 | **Display-шрифт**: оставить Montserrat для hero/заголовков (новый) или чистый Inter (старый)? | a) Montserrat (рекомендация); b) Inter | визуальный | **b) только Inter**, Montserrat удалён (3c.7b-1) |
| Q4 | **Заглушки старого UI** («Забыли пароль?», social G/GH/D, «Перейти в модуль…», order-tracker «07», rename-input): точно не переносить? | a) reject (рекомендация); b) перенести как декор без действия (a11y-риск) | a11y | **b) social G/GH/D — неактивные кнопки с «Скоро»** (3c.7b-1); остальные заглушки («Забыли пароль?», «Перейти в модуль…», order-tracker, rename-input) — reject |
| Q5 | **Табы vs отдельные страницы** для входа/регистрации: один экран с табами (старый) или два маршрута (новый)? | a) табы (рекомендация — как в старом); b) маршруты + таб-визуал | структура/роутинг | **a) один экран** с flip-картой; оба маршрута `/login`/`/register` сохранены, flip синхронизирован с адресом (3c.7b-1) |

### 4.2 Что сделано в 3c.7b-4 (2026-12-09)

Ограничения §4 соблюдены, отличия и детали:

- **Ассет**: `scripts/optimize-auth-object.mjs` (dev-only, gltf-transform + sharp) —
  dedup/prune/weld, текстуры 1024 PNG → **512 WebP q82**, геометрия Meshopt.
  **3648 KB → 209 KB (−94.4%; текстуры 3153 → 85 KB)**, бюджет ≤300 KB проверяется
  в самом скрипте. Исходник остаётся только в истории git; оптимизированный файл
  — `frontend/public/assets/models/auth-object.glb` (именно `/assets/**`: только
  этот префикс nginx кэширует immutable и Gateway пробрасывает). URL несёт
  контент-хэш (`src/generated/auth-model-version.ts`, `--check` в `make verify`).
  До/после — `docs/screenshots/3c7b4-glb-before-after.png` (реальные кадры той же
  сцены) и `docs/design/ASSETS.md`.
- **Сцена**: `features/auth/scene/auth-scene-renderer.ts` — порт `auth-visuals.js`
  (камера 55°/z 7.3, три `PointLight` + fill + rim + ambient, якорь −0.4 ширины
  вида / y −1.8, таблица материалов по стадиям, параллакс с отключением на touch).
  Осознанные отличия описаны в шапке файла (время-независимое вращение, «баг с
  переменной» света зафиксирован явно, нет CSS-blur поверх canvas).
- **Качество**: `scene/quality.ts` — чистая машина `full→degraded→static`
  (прогрев 1 с, окно 2 с, пороги 40/24; батарея ≤15% без зарядки, `saveData`,
  reduced-motion, `document.hidden`, DPR ≤2), тумблер «Эффекты» (Авто/Вкл/Выкл,
  localStorage с try/catch) вне lazy-чанка. 14 unit-тестов на подменяемых часах.
- **Lazy/fallback**: `AuthScene` грузится `React.lazy` + `requestIdleCallback`
  (таймаут-фолбэк) **после первого кадра формы**; статичный кадр сцены
  (`scripts/gen-auth-still.mjs`, свой WebP) показывается до готовности сцены, при
  отсутствии WebGL, при потере контекста и при `static`.
- **Замеры**: FPS под SwiftShader в e2e-стенде ниже порога — для проверок
  пикселей существует e2e-only `__authSceneQualityOverride` (сборка с
  `VITE_E2E_DIAGNOSTICS=1`); сам прогрев стартует только после загрузки GLB,
  чтобы не наказывать посетителя за стоимость загрузки. Отдельного
  headless-замера FPS «до первого кадра» нет — вместо него:
  время до `data-auth-scene-live="true"` в e2e (типично 1.5–2.5 с под
  SwiftShader; на GPU — единицы кадров) и стабильность 10 циклов заходов.
