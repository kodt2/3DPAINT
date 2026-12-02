# PORT_PLAN.md — план переноса старого дизайна в SPA (для шага 3c.7b)

> Документ — **спецификация** для 3c.7b. В 3c.7a код SPA не изменялся.
> Правило приоритета: при конфликте значения старого дизайна и палитры ТЗ 3c.6
> **выигрывает старый дизайн** (решение человека). Все конфликты — в §2.

## 1. Порядок переноса экранов

| Этап | Что | Зависимости | Оценка |
|------|-----|-------------|--------|
| P1 | Дизайн-токены: токены старого дизайна в `frontend/src/styles/tokens.css` (§2), базовые стили glass-панелей/кнопок/инпутов в `index.css` | — | S |
| P2 | Экран входа: split-layout 60/40, бренд + hero, табы, floating labels, shimmer-кнопки, status-стили (без 3D — с fallback-фоном) | P1 | M |
| P3 | Экран регистрации: табы + валидация (тексты/поведение нового UI сохраняются) | P2 | S |
| P4 | Каркас библиотеки: sidebar (профиль, nav, collapse), topbar-блок, glass-панели | P1 | M |
| P5 | Карточка модели: стиль превью/имени/бейджей старого, skeleton/placeholder в стиле старого, слот `<img alt>` под превью Фазы 6 | P4 | M |
| P6 | Upload: drag&drop в существующий UploadPanel, drop-zone-стиль, pipeline-визуализация (3 шага) как слой над очередью | P4 | M |
| P7 | 3D-сцена входа: lazy-чанк + fallback + оптимизированный GLB (блокируется Q1) | P2 | L |
| P8 | Финал: скриншоты 1280/390 (все состояния), axe, E2E, отчёт о размере бандла | P2–P7 | S |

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
| `--font-display` | `Montserrat` | Inter только | **Открытый вопрос Q3**; по умолчанию оставляем Montserrat для hero/заголовков (улучшает, не противоречит «старый дизайн» — там просто не было display-шрифта) |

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
| `features/auth/AuthLayout.tsx` | **создать** | split-layout 60/40, бренд, hero-зона (обёртка для Login/Register) |
| `features/auth/AuthTabs.tsx` | **создать** | toggle-pill с ARIA tablist (смена `/login`↔`/register` через navigate; flip-анимация заменяется crossfade) |
| `features/auth/HeroText.tsx` | **создать** | динамический h1/p с fade+blur-сменой (reduced-motion: мгновенно) |
| `features/auth/LoginPage.tsx` | изменить | обёртка в AuthLayout, floating labels, shimmer-кнопка; **тексты/логика без изменений** |
| `features/auth/RegisterPage.tsx` | изменить | то же + 3-й режим сцены (если P7 готов) |
| `features/library/Sidebar.tsx` | **создать** | sidebar: toggle, профиль (локальный SVG-аватар + status-dot), nav «Моя библиотека» (active); мёртвые пункты и order-tracker **не переносить** |
| `features/library/LibraryPage.tsx` | изменить | каркас grid-обёртки под sidebar; **список/пагинация/delete/статусы — без изменений** |
| `features/library/LibraryCard.tsx` (вынести из LibraryPage) | вынести + изменить | стиль превью/имени/бейджей; слот `<img alt>` под превью Фазы 6 (уже есть ModelPreview — стилизуем) |
| `features/upload/UploadPanel.tsx` | изменить | drop-zone-стиль + drag&drop-обработчики (события уже есть: `dragOver`), pipeline-шаги как визуальный слой (aria-live списка очереди сохраняется) |
| `features/auth/AuthScene.tsx` (P7) | **создать** (lazy) | 3D-сцена входа, §4 |
| `e2e/design-*.spec.ts` | изменить | новые состояния: табы, drop-zone, pipeline, sidebar-collapsed, reduced-motion |
| `docs/screenshots/` | добавить | `3c7-*.png` (1280×800, 390×844) |

**Не трогаем** (принято человеком / не в раме): `features/viewer/*` (viewer),
`features/notfound/*`, `api/*`, `lib/*`, роутинг, тексты пользователей (кроме
визуальных подписей, отсутствующих в новом UI: hero, «Загрузить файлы» — только
где уже есть эквивалент).

## 4. 3D-сцена входа (P7) — подход в новых ограничениях

**Актив**: `wwwroot/models/auth-object.glb` из git-истории (`pre-razor-removal`),
2 меша, 1 PBR-материал, 4 PNG-текстуры (baseColor/occlusion/emissive/normal),
3.7 MB. **Лицензия неизвестна (Q1) — без ответа человека P7 не стартует.**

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
7. **Узкие экраны (≤768px)**: live-сцена **не** рендерится — статичный fallback
   (батарея/перф мобилки); решение зафиксировано здесь, отменить — Q5.
8. **Без внешних запросов**: GLB — локальный ассет `frontend/public/models/`.
9. **Сцена не под blur-слоями** и не под viewer-canvas (viewer другой маршрут).
10. Режимы (login/register N полей) — портируются из `syncVisualProgress`;
    при reduced-motion — один статичный режим.

## 5. Оценка размера бандла

| Чанк | До (3c.6) | После (оценка) | Прирост |
|------|-----------|----------------|---------|
| index JS | (3c.6 baseline) | +~2–4 KB gzip (React.lazy-обёртки, AuthTabs-стэйт) | ≤ 15 KB ✅ |
| index CSS | 3.52 KB gzip | +~3–5 KB (новые классы, градиенты, shimmer) | — |
| auth-3d JS (lazy, новый) | — | ~15–25 KB gzip (сцена) + общий vendor three.js ~160 KB gzip (уже грузится на viewer) | изолирован ✅ |
| GLB (локальный ассет) | — | ≤ 300 KB (после optimize) | не в JS-бандле ✅ |
| Фallback PNG | — | ~60–120 KB (webp-альтернатива — ~40 KB) | только при отсутствии WebGL |
| Шрифты | self-hosted Inter+Montserrat | без изменений | ✅ |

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

| # | Вопрос | Варианты | Влияние |
|---|--------|----------|---------|
| Q1 | **Лицензия/происхождение `auth-object.glb`** («Spartan_Black_Shader», 3.7 MB, в истории с коммита «all old progress» без атрибуции). Можно ли его использовать в новом SPA? | a) свой/CC0 — переносим; b) коммерческий — покупаем/заменяем; c) неизвестно — заменяем на собственный объект (fallback-икосаэдр legacy как старт) | Блокирует P7 |
| Q2 | **3D на мобильных (≤768px)**: live-сцена или статичный fallback? | a) fallback (рекомендация, §4.7); b) live с DPR 1 | perf/батарея |
| Q3 | **Display-шрифт**: оставить Montserrat для hero/заголовков (новый) или чистый Inter (старый)? | a) Montserrat (рекомендация); b) Inter | визуальный |
| Q4 | **Заглушки старого UI** («Забыли пароль?», social G/GH/D, «Перейти в модуль…», order-tracker «07», rename-input): точно не переносить? | a) reject (рекомендация); b) перенести как декор без действия (a11y-риск) | a11y |
| Q5 | **Табы vs отдельные страницы** для входа/регистрации: один экран с табами (старый) или два маршрута (новый)? | a) табы (рекомендация — как в старом); b) маршруты + таб-визуал | структура/роутинг |
