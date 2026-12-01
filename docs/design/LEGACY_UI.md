# LEGACY_UI.md — инвентаризация старого Razor UI (шаг 3c.7a)

> Цель шага: разведка и спецификация для переноса старого дизайна в SPA (3c.7b).
> Документ описывает **всё**, что было в старом UI: экраны, состояния, токены,
> анимации, интерактивность, тексты, 3D, адаптивность, сторонние библиотеки и лицензии.
> Сам код SPA в шаге 3c.7a **не изменялся**.

## 1. Источник и извлечение

- Источник истины: тег **`pre-razor-removal`** (`aa3ef10`), пути
  `legacy/monolith/Views` и `legacy/monolith/wwwroot`.
- Команда перечисления файлов:
  `git ls-tree -r --name-only pre-razor-removal -- legacy/monolith/Views legacy/monolith/wwwroot`
- Извлечение в репозиторий (ничего вне репозитория):
  `git archive pre-razor-removal legacy/monolith/Views legacy/monolith/wwwroot | tar -x -C .tmp/legacy-ui/`
- Каталог **`.tmp/legacy-ui/`** добавлен в `.gitignore` и не коммитится
  (включая третий-партиски-ассеты и GLB — см. §10).
- Для запуска старика использован отдельный worktree **`.tmp/legacy-stand`**
  (detached, `pre-razor-removal`) + compose-файл `.tmp/legacy-ui/stand/compose.yml`
  (проект `3dpaint-legacy`, подсеть `172.31.0.0/16`, порты 18290/19100/15432).
- Скриншоты: `.tmp/legacy-ui/stand/shoot.mjs` (Playwright, headless Chromium,
  SwiftShader WebGL: `--enable-unsafe-swiftshader`), результат —
  `docs/screenshots/legacy/` (18 PNG, ≤ 230 KB каждый, итого 2.9 MB).

Старая UI-поверхность — **ровно 2 экрана**:

| # | Экран | Маршрут | Layout |
|---|-------|---------|--------|
| 1 | Auth (вход + регистрация, один экран с табами) | `GET /Account/Auth` (и `GET /`) | `_AuthLayout` |
| 2 | Dashboard / библиотека | `GET /Home/Index` (только авторизованный) | `_HomeLayout` |

Отдельных модалок, страниц «404», «не найдено» и т.п. в старом UI **не было**:
- ошибка 404 → стандартная страница Kestrel/ASP.NET (без дизайна);
- «модель не найдена» → не существовало (не было отдельной страницы модели);
- пустая библиотека → просто пустая сетка (без empty-state).

## 2. Экран 1 — Auth (`Views/Account/Auth.cshtml`, layout `_AuthLayout`)

### 2.1 Структура

```
canvas#bgCanvas                     — full-viewport WebGL-фон (z-index 0, pointer-events: none)
.split-layout (grid 60% / 40%)
  .canvas-zone                      — левая зона: бренд + hero-текст
    .brand-logo  «3D» + <span>PAINT</span> (cyan, glow)
    .brand-hint «Первая интерактивная платформа для 3D-раскраски»
    .hero-text
      h1#dynamic-title    «С возвращением в Студию»
      p#dynamic-subtitle  «Открой проекты, ассеты и рабочие сцены за пару секунд.»
  .form-zone
    .form-zone-lighting             — 2 «неоновых лампы» (div, blur 85px)
      .neon-lamp.purple (230×230, top-right, opacity .55)
      .neon-lamp.cyan   (230×230, bottom-left)
    .glass-card#authBox             — карточка формы (max 460px)
      .toggle-container (role=tablist)
        .toggle-pill (слайд-индикатор, градиент purple→cyan, glow)
        button.toggle-btn «Вход» / «Регистрация»
      form#loginForm.auth-form
        input-group: иконка «✉» + input[name=Login] + floating label «Email»
        input-group: иконка «🔒» + input[name=Password] + label «Пароль»
        .forgot-link «Забыли пароль?» (href="#", мёртвая)
        button.btn-glow.purple.submit-btn «Войти» (+ .btn-loader спиннер)
        .social-divider «Или войдите через»
        .social-grid: 3 декоративные кнопки G / GH / D (без действий)
      form#registerForm.auth-form.hidden
        input-group «👤» ФИО (FullName)
        input-group «📅» Дата рождения (text→date на focus, date-ghost «дд.мм.гггг»)
        input-group «✉» Логин
        input-group «🔐» Пароль
        button.btn-glow.cyan.submit-btn «Создать аккаунт» (+ .btn-loader)
      p#statusMessage.status-message (aria-live=polite)
```

### 2.2 Состояния экрана

| Состояние | Как достигается | Скриншот |
|-----------|-----------------|----------|
| login (по умолчанию) | — | `legacy-auth-login-1280/390` |
| login: ошибка | `#statusMessage.error` («Неверный логин или пароль») | `legacy-auth-login-error-1280` |
| register: пусто | тап «Регистрация» | `legacy-auth-register-empty-1280` |
| register: прогресс (3 из 4 полей) | заполнение полей → 3D «красится» | `legacy-auth-register-progress-1280/390` |
| register: успех | `#statusMessage.success` + форма скрывается (`.hidden`), таб возвращается на «Вход» | `legacy-auth-registered-success-1280` |
| submit: loading | `.submit-btn.loading` — текст кнопки исчезает, спиннер `.btn-loader` | (состояние кнопки) |

### 2.3 Дизайн-значения (экран Auth)

Все переменные из `_AuthLayout.cshtml` (инлайн-`<style>`, ~590 строк — **весь** CSS экрана):

```css
:root {
  --bg-dark: #0D0D12;
  --bg-soft: #12121a;
  --neon-cyan: #00F0FF;
  --neon-purple: #8A2BE2;
  --text-main: #f1f4ff;
  --text-muted: #97a0bb;          /* на Auth */
  --glass-bg: rgba(18, 20, 30, 0.46);
  --glass-border: rgba(255, 255, 255, 0.11);
}
```

| Элемент | Значения |
|---------|----------|
| Фон body | `radial-gradient(80% 120% at 10% 0%, #171726 0%, #0D0D12 55%)`, `overflow: hidden`, 100vh |
| Overlay-градиент | `.split-layout::before`: `radial-gradient(55% 70% at 72% 12%, rgba(138,43,226,.2), transparent 62%), radial-gradient(60% 72% at 35% 88%, rgba(0,240,255,.12), transparent 60%)` |
| Сетка | `grid-template-columns: 60% 40%`, высота 100vh |
| Glass-карточка | `width: min(460px, 100%)`, `padding: 2rem`, `border-radius: 24px`, `border: 1px solid var(--glass-border)`, `background: var(--glass-bg)`, `box-shadow: 0 35px 90px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,255,255,.08)`, `backdrop-filter: blur(18px)`, `transition: transform .65s cubic-bezier(.25,.8,.25,1), box-shadow .35s ease` |
| Hover карточки | `box-shadow: 0 38px 100px rgba(0,0,0,.65), inset 0 1px 0 rgba(255,255,255,.1)` |
| Flip-анимация | `.glass-card.flipping { transform: rotateY(180deg) }` — при смене таба (680 ms) |
| Brand-logo | 1.2rem, 700, letter-spacing .08em, `text-shadow: 0 0 18px rgba(0,240,255,.45)`; `<span>` — cyan |
| Hero h1 | `clamp(2rem, 5vw, 4rem)`, line-height 1.08, градиентный текст `linear-gradient(92deg, #ffffff 5%, #dce4ff 48%, #9bb9ff 100%)` + `background-clip: text`, `text-shadow: 0 0 36px rgba(111,142,255,.18)`; смена текста: opacity/translateY(14px)/blur(5px), .35s |
| Hero p | 1.05rem, muted, max-width 38ch |
| Toggle-контейнер | padding 5px, radius 14px, bg `rgba(255,255,255,.03)`, border `rgba(255,255,255,.07)`; pill: `linear-gradient(120deg, rgba(138,43,226,.45), rgba(0,240,255,.22))`, `box-shadow: 0 0 25px rgba(138,43,226,.28)`, `transition: transform .38s ease` |
| Кнопки toggle | font 600, padding `.7rem .3rem`; active — `--text-main`, inactive — muted |
| Инпуты | radius 12px, border `rgba(255,255,255,.16)`, bg `rgba(10,12,20,.58)`, padding `1rem .95rem .38rem 2.2rem`, 1rem, caret cyan; **floating label** (0.95rem → 0.72rem, `#cbd6ff` при focus/заполнении); focus: border transparent + `box-shadow: 0 0 0 1px rgba(0,240,255,.5), 0 0 18px rgba(138,43,226,.2)`, bg `rgba(9,11,18,.75)`; иконка масштабируется 1.14× |
| Кнопка primary | `.btn-glow.purple`: radius 12px, padding `.95rem 1rem`, 700, `linear-gradient(135deg, #6a1ed0, #8A2BE2)`; hover: translateY(-1px) + **shimmer-блик** (`::before` градиент, translateX(-130%→130%), .65s) |
| Кнопка cyan | `.btn-glow.cyan`: `linear-gradient(135deg, #0095b8, #00F0FF)` |
| Спиннер | 18px, border 2px `rgba(255,255,255,.35)`, top-color #fff, `spin 1s linear infinite` |
| Social-кнопки | radius 12px, border `rgba(255,255,255,.12)`, bg `rgba(255,255,255,.03)`, padding .6rem; hover: translateY(-2px) + тень |
| Divider | «Или войдите через», линии `linear-gradient(90deg, transparent, rgba(255,255,255,.2), transparent)` |
| Status | 0.85rem, min-height 1.1rem; error `#ff7b9f`, success `#7cf4ca` |
| Неоновые лампы | 230×230px, `filter: blur(85px)`, opacity .55, purple top-right (-50/-50), cyan bottom-left (-100/-60) |
| Checkbox (custom, в CSS есть) | 18×18, radius 6px, checked: cyan border + glow `0 0 8px rgba(0,240,255,.5)`, галочка 38° |

### 2.4 Анимации и интерактивность (Auth)

| Эффект | Параметры |
|--------|-----------|
| Смена таба | flip карточки `rotateY(180deg)`, .65s `cubic-bezier(.25,.8,.25,1)`; смена hero-текста: fade+blur+shift .35s ease |
| 3D-реакция на форму | материалы модели меняются по числу заполненных полей (см. §6.1) |
| Parallax 3D | `pointermove` → смещение pivot (0.22/0.18, lerp 0.06) и источников света |
| Blur-пульс при hover формы | `filter: blur(0.35px * (0.8+0.08·sin(2ms·t)))` на canvas |
| Focus инпута | glow-кольцо, scale иконки .2s |
| Hover кнопок | lift + shimmer (см. §2.3) |
| Visibility | `document.hidden` → cancelAnimationFrame (анимация останавливается) |
| Context loss | `webglcontextlost` → stop; `webglcontextrestored` → resume |

### 2.5 Тексты (Auth, оригинал)

«3DPAINT», «Первая интерактивная платформа для 3D-раскраски»,
«С возвращением в Студию» / «Открой проекты, ассеты и рабочие сцены за пару секунд.» (login),
«Добро пожаловать в Студию» / «Создай аккаунт и начни раскрашивать свои 3D-проекты.» (register — из `auth-logic.js`),
«Вход», «Регистрация», «Email», «Пароль», «Забыли пароль?», «Войти», «Или войдите через»,
«ФИО», «Дата рождения», «дд.мм.гггг», «Логин», «Создать аккаунт»,
«Неверный логин или пароль», «Регистрация успешна!», «Похоже, вы уже с нами. Попробуйте войти.»
(точные формулировки ошибок — из `auth-logic.js` / контроллера).

## 3. Экран 2 — Dashboard (`Views/Home/Index.cshtml`, layout `_HomeLayout`)

### 3.1 Структура

```
.app-shell (grid 320px / 1fr; collapsed: 92px / 1fr)
  aside.sidebar.glass-panel
    button#sidebarToggle «☰» (40×40, aria-label="Toggle sidebar")
    .profile-block
      .avatar: placehold.co 84×84, 56px круг, border rgba(255,255,255,.2)
      .status-dot (12px cyan, glow, title="Online")
      h2 «Алексей С.», p «User dashboard»
    nav.sidebar-nav (gap 8px)
      .nav-item.active «Моя библиотека»
      .nav-item «Избранное»
      .nav-item «Общие проекты»
      .nav-item «Мастерская раскраски»
    .order-tracker.glass-inset
      p «Активные заказы 3D-печати», strong#activeOrders «07»
      .tracker-pulse (10px cyan, pulse 1.8s infinite)
  main.main-content (padding 22px, gap 18px)
    header.topbar.glass-panel
      h1 «Premium Dark Asset Hub» (24px)
      p «Ваши 3D-файлы с безопасной загрузкой в MinIO»
      .topbar-actions:
        button.btn.btn-secondary#uploadOpenBtn «Загрузить файлы»
        button.btn.btn-primary «Перейти в модуль покраски» (мёртвая)
        button.btn.btn-primary «Перейти в модуль заказа» (мёртвая)
    section#assetGrid.asset-grid (aria-label="3D asset grid", JS-заполняется)
.upload-drawer#uploadDrawer (fixed bottom, translateY(110%) → 0)
  .upload-sheet.glass-panel (max 900px)
    h2 «Upload Panel», button ✕ (aria-label="Close")
    section#uploadPipeline.pipeline.hidden (aria-live=polite)
      h2 «Pipeline Visualization»
      3× .pipeline-step: «Загрузка» / «Анализ геометрии» / «Генерация превью»
      .progress-shimmer (8px, shimmer 2.1s)
    label#dropZone.drop-zone (for=uploadInput)
      p «Перетащите STL / OBJ / STEP / GLB файлы сюда»
      small «Максимум 500 MB.»
      input#uploadInput (accept=".stl,.obj,.step,.stp,.glb", hidden)
    .validation-list#validationList
```

Карточка файла (создаётся в JS, `createAssetCard`):

```
article.asset-card.glass-panel (min-height 290px)
  .asset-preview (160px, radius 12px, border rgba(255,255,255,.12), bg rgba(10,10,20,.55))
    img.asset-thumb (SVG-миниатюра, presigned) ИЛИ div.asset-skeleton (shimmer)
  .asset-meta
    input.asset-name (readonly, inline-rename UI — без сохранителя)
    .asset-badges: span.badge (размер, напр. «3.6 MB»), span.badge.ready «Ready for Print»
    .asset-actions: a.action-chip «Открыть» (→ previewUrl, target=_blank)
```

### 3.2 Состояния экрана

| Состояние | Скриншот |
|-----------|----------|
| Пустая библиотека (пустая сетка, **без** empty-state) | `legacy-library-empty-1280/390` |
| Карточки с SVG-превью | `legacy-library-cards-1280/390` |
| Карточки без превью → 3D-сцены в карточках (2 canvas) | `legacy-library-cards-3d-1280` |
| Upload-drawer открыт | `legacy-upload-drawer-1280/390` |
| Pipeline: шаг «Загрузка» (fetch в полёте) | `legacy-upload-pipeline-1280` |
| Ошибка загрузки (validation-item.error) | `legacy-upload-error-1280/390` |
| Sidebar свёрнут (92px, `font-size: 0` на текстах) | `legacy-sidebar-collapsed-1280` |

### 3.3 Дизайн-значения (Dashboard)

`_HomeLayout.css` ≈ `wwwroot/css/home-dashboard.css` (почти идентичны; в
`home-dashboard.css` дописан хвост: `.hidden`, `.drag-over`, `.validation-item.*`,
`.asset-thumb`). Подключается только `home-dashboard.css`.

```css
:root {
  --bg-dark: #0D0D12;  --bg-soft: #12121a;
  --primary: #8A2BE2;  --secondary: #00F0FF;
  --text-main: #f1f4ff; --text-muted: #9ca4bc;   /* на Dashboard, отличается от Auth */
  --glass: rgba(255, 255, 255, 0.04);
  --glass-border: rgba(255, 255, 255, 0.10);
}
```

| Элемент | Значения |
|---------|----------|
| Фон body | два radial-градиента: `55% 60% at 5% 5%` purple .18, `60% 70% at 95% 95%` cyan .12, база `#0D0D12` |
| App-shell | grid `320px / minmax(0,1fr)`, collapsed `92px / 1fr`, `transition: grid-template-columns .35s ease` |
| Glass-panel | bg `rgba(255,255,255,.04)`, border 1px `rgba(255,255,255,.10)`, `backdrop-filter: blur(24px)`, `box-shadow: inset 0 1px 0 rgba(255,255,255,.08), 0 22px 44px rgba(0,0,0,.3)`, GPU-хинты (`translate3d`, `backface-visibility`, `clip-path: inset(0)`) |
| Sidebar | padding 22px 16px, gap 16px, border-right 1px |
| Toggle | 40×40, radius 10px, border `rgba(255,255,255,.16)`, bg `rgba(255,255,255,.05)` |
| Avatar | 56px круг, border `rgba(255,255,255,.2)`; status-dot 12px cyan `box-shadow: 0 0 14px var(--secondary)` |
| Profile | h2 16px, p 12px muted |
| Nav-item | padding 11px 12px, radius 12px, bg `rgba(255,255,255,.02)`, transition .28s; hover/active: border `rgba(138,43,226,.8)` + `box-shadow: 0 0 20px rgba(138,43,226,.24)` |
| Glass-inset | radius 16px, padding 12px, border `rgba(255,255,255,.10)`, bg `rgba(10,10,18,.55)` |
| Tracker | strong 30px cyan; pulse-точка 10px, `pulse 1.8s infinite` (scale .9→1.15) |
| Topbar | radius 18px, padding 16px, h1 24px |
| Кнопки | radius 12px, padding 10px 14px, transition .24s; primary `linear-gradient(135deg, #6d1ddd, #8A2BE2)`; secondary `linear-gradient(135deg, #008da4, #00d8ef)`; hover: translateY(-1px) + brightness(1.08) |
| Pipeline | radius 18px; шаги: radius 10px, border `rgba(255,255,255,.09)`, bg `rgba(255,255,255,.03)`; active: cyan border .5 + `0 0 14px rgba(0,240,255,.18)`; shimmer-полоса 8px, `shimmer 2.1s linear infinite` (градиент purple→cyan→purple, 260%) |
| Сетка карточек | `repeat(auto-fill, minmax(260px, 1fr))`, gap 14px |
| Карточка | radius 16px, padding 12px, min-height 290px |
| Превью | 160px, radius 12px, border `rgba(255,255,255,.12)`, bg `rgba(10,10,20,.55)` |
| Skeleton | shimmer 1.6s (градиент white .04/.14/.04, 220%) |
| Имя | input readonly 15px 600, белый |
| Badge | pill, 11px, padding 4px 8px, border `rgba(255,255,255,.12)`; ready: `#84ffd2` / border `rgba(132,255,210,.45)` |
| Action-chip | pill, 12px, padding 6px 10px, border `rgba(255,255,255,.17)` |
| Drawer | fixed bottom, `translateY(110%)`→0, .35s ease, z-index 10, padding 16px; sheet max 900px, radius 20px, padding 18px |
| Drop-zone | radius 16px, **dashed** border `rgba(0,240,255,.6)`, bg `rgba(0,240,255,.06)`, padding 24px, `pulseBorder 2s infinite` (glow до `0 0 24px rgba(0,240,255,.25)`); drag-over: purple border .95, bg purple .12, glow `0 0 30px rgba(138,43,226,.4)` |
| Validation | ok `#84ffd2`, error `#ff8e9f`, префиксы «✅» / «⚠️» |
| Ключевые анимации | `shimmer` (bg-position 100%→-100%), `pulse` (opacity .5→1, scale .9→1.15), `pulseBorder`, `spin` (auth) |

### 3.4 Интерактивность (Dashboard)

- **Sidebar toggle**: click → `.sidebar-collapsed` (grid 320→92px, .35s; в свёрнутом
  режиме `.profile-meta`, `.integration-hints`, `.nav-item` получают `font-size: 0` —
  хак скрытия, а не `display:none`).
- **Upload drawer**: открыть кнопкой / закрыть ✕; `aria-hidden` синхронизируется.
- **Drag & drop** на drop-zone: dragenter/dragover → `.drag-over`; drop → валидация + upload.
- **Валидация файла** (JS): расширение из `.stl/.obj/.step/.stp/.glb`, размер 1 B–500 MB;
  сообщения: «Формат поддерживается: GLB», «Размер файла: 3.56 MB»,
  «Недопустимый формат: .txt», «Размер должен быть от 1 байта до 500 MB».
- **Pipeline**: шаг «Загрузка» (реальный `POST /api/files/upload`), затем «Анализ
  геометрии» (450 ms), «Генерация превью» (450 ms), success-строка
  «Файл успешно загружен, превью создано.»; через 900 ms pipeline скрывается,
  сетка перечитывается (`GET /api/files`).
- **Карточки**: имя — readonly input (UI переименования, сохранитель **не реализован**);
  «Открыть» — presigned URL файла в новой вкладке; hover 3D-карточки → ускоренное
  вращение (0.01 → 0.028 рад/кадр).
- **Lazy 3D**: `IntersectionObserver` (threshold 0.25) — сцена стартует при входе
  карточки во viewport, останавливается при выходе.
- **beforeunload**: dispose всех сцен.

### 3.5 Тексты (Dashboard, оригинал)

«Алексей С.», «User dashboard», «Моя библиотека», «Избранное», «Общие проекты»,
«Мастерская раскраски», «Активные заказы 3D-печати», «07»,
«Premium Dark Asset Hub», «Ваши 3D-файлы с безопасной загрузкой в MinIO»,
«Загрузить файлы», «Перейти в модуль покраски», «Перейти в модуль заказа»,
«Upload Panel», «Pipeline Visualization», «Загрузка», «Анализ геометрии»,
«Генерация превью», «Перетащите STL / OBJ / STEP / GLB файлы сюда»,
«Максимум 500 MB.», «Открыть», «Ready for Print», «Toggle sidebar», «Close»,
«Online», «3D Studio - Main» (title).

## 4. Общие шрифты и размеры

- **Шрифт: Inter** (300/400/500/700), **Google Fonts CDN** (`fonts.googleapis.com`,
  `display=swap`) — внешний запрос! В 3c.7b заменяется self-hosted (уже есть в SPA).
- Fallback: `system-ui, sans-serif`.
- Базовый размер: наследуемый 16px (на Auth); на Dashboard явно не задан
  (`site.css` с `font-size: 14px` **не подключается** — мёртвый файл).
- Заголовки: hero h1 `clamp(2rem, 5vw, 4rem)` (mobile: 18–22px), topbar h1 24px,
  profile h2 16px, card name 15px.

## 5. Breakpoints

| Breakpoint | Auth | Dashboard |
|------------|------|-----------|
| > 1024px | split 60/40 | shell 320px + контент |
| ≤ 1024px | split → колонка (canvas 40vh / form 60vh) | shell → одна колонка (sidebar сверху) |
| ≤ 768px | **fullscreen-canvas**: форма поверх, hero снизу по центру (18–22px), бренд top-left; `:focus-within` прячет бренд/hero | sidebar 92px-логика та же; карточки `minmax(260px,1fr)` → 1 колонка |

Mobile Auth: `100svh`, canvas absolute inset 0, glass-card `scale(0.96)` max 420px,
input `font-size: 16px` (против iOS-zoom).

## 6. 3D-элементы

### 6.1 Экран Auth — `js/auth-visuals.js` (модуль, Three.js r157)

| Параметр | Значение |
|----------|----------|
| Canvas | `#bgCanvas`, fixed inset 0, full-viewport, z-index 0, `pointer-events: none` |
| Renderer | `WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' })`, DPR ≤ 2 |
| Камера | `PerspectiveCamera(55, aspect, 0.1, 100)`, позиция (0, 0, 7.3) |
| Модель | `/models/auth-object.glb` (**3.7 MB**, 2 меша, 1 PBR-материал «Spartan_Black_Shader»), `scale(10)`, emissive `#042730` @ 0.45 |
| Fallback | `IcosahedronGeometry(1.8, detail 4)`, cyan wireframe (если GLB не загрузился) |
| Якорь модели | `baseModelX = -0.4 · viewHalfWidth` (центр левой зоны), `baseModelY = -1.8` |
| Свет | 3× `PointLight(0xa358e8, 100, 25)` @ (4,3,5),(4,3,3),(4,3,7); `PointLight(0xf0f0ff, 50, 25)` @ (−4,−2,4); `DirectionalLight(0xffffff, 0.45)` @ (−2,1,−3); `AmbientLight(0xffffff, 0.25)` |
| Вращение | `model.rotation.y += 0.001`/кадр (~6°/с) |
| Parallax | pivot.x/y → `base ± pointer·(0.22/0.18)`, lerp 0.06; свет следует за курсором |
| Hover формы | canvas `blur(0.35px)` пульс |
| Pause | `document.hidden` → stop; `webglcontextlost` → stop |

**Состояния материала** (`syncVisualProgress`):

| Режим | Материал | Свет |
|-------|----------|------|
| login | сплошное: color `#d8dbef`, roughness .22, metalness .9, emissive `#1f0a3f` | ключ `#a358e8` 36, fill `#f0f0ff` 32 |
| register, 0 полей | wireframe cyan `#00f0ff`, emissive `#00f0ff` | белый, 20/15 |
| register, 1 поле | матовый серый `#7a7a7a` (roughness 1, metalness 0) | белый, 25/20 |
| register, 2 поля | «красится»: `#3498db`, emissive `#042730` | белый, 25/20 |
| register, 3 поля | то же + цветной свет | ключ 30, fill 25 |
| register, 4 поля | = login (металлический «идеальный») | 36/32 |

### 6.2 Карточки Dashboard — `js/home-dashboard.js`

| Параметр | Значение |
|----------|----------|
| Сцена на карточку | `WebGLRenderer({ antialias, alpha })` в `.asset-preview`, DPR ≤ 1.5 |
| Камера | `PerspectiveCamera(45, w/h, 0.1, 100)` @ (0, 0, 4) |
| Свет | `HemisphereLight(0xffffff, 0x444444, 1.5)` + `PointLight(0xffffff, 1)` @ (2,2,2) |
| Модель | GLB из presigned `previewUrl` (GLTFLoader), центрируется Box3; **не-GLB** — фиолетовый куб `BoxGeometry(1)` `#8a2be2` |
| Вращение | 0.01 рад/кадр, hover — 0.028 |
| Lifecycle | IntersectionObserver 0.25: start/stop; `beforeunload` → stop всех |

**Важно**: 3D-путь карточек на практике почти мёртв — backend всегда создаёт
SVG-миниатюру (`thumbnailUrl`), а 3D стартует только когда `.asset-thumb` отсутствует
(проверено на стенде: вставленные вручную строки без `thumbnail_path` дают 2 живых
canvas; при нормальных данных — 0).

## 7. Иконки и графика

- Иконки инпутов — **эмодзи-глифы**: ✉, 🔒, 👤, 📅, 🔐 (текст, не иконки).
- Кнопки: «☰» (toggle), «✕» (закрыть), «✅»/«⚠️» (валидация) — тоже текст.
- Brand — текст «3DPAINT» (без логотип-графиков).
- Avatar — `https://placehold.co/84x84/png` (**внешний запрос**!).
- favicon.ico — 2 иконки (32/16), 5.4 KB, в `wwwroot/`.
- Social-кнопки — буквы G/GH/D (декор).
- 3D-модель — `auth-object.glb` (см. §6.1).

## 8. Сторонние библиотеки, версии, лицензии

| Ассет | Версия | Лицензия | Используется в views? | Статус для 3c.7b |
|-------|--------|----------|------------------------|------------------|
| three.js (`wwwroot/lib/three/`) | r157 | MIT | Да (auth-visuals, home-dashboard) | В SPA уже есть three.js (viewer) — переиспользовать из node_modules, **не** коммитить копию |
| GLTFLoader | r157 | MIT | Да | Уже в SPA |
| Bootstrap | 5.3.3 | MIT | **Нет** (мёртвый) | Не переносить |
| jQuery | 3.7.1 | MIT | **Нет** (мёртвый) | Не переносить |
| jquery-validation | (dist) | MIT | **Нет** | Не переносить |
| jquery-validation-unobtrusive | 4.0.0 | Apache-2.0 | **Нет** | Не переносить |
| site.css | — | — | **Нет** (ни один layout его не подключает) | Не переносить |
| Inter (Google Fonts) | — | OFL 1.1 | Да (CDN) | Уже self-hosted в SPA (@fontsource) — использовать свой |
| `auth-object.glb` | — | **неизвестна** | Да (декор auth) | **Вопрос к человеку**: происхождение (материал «Spartan_Black_Shader», добавлен коммитом «all old progress» без атрибуции); для переноса обязателен ответ + оптимизация 3.7 MB → ≤ ~300 KB |
| placehold.co (avatar) | — | сервис | Да (внешний) | Заменить локальным SVG/инициалом (внешние запросы запрещены) |
| favicon.ico | — | собственный | Да | Можно переиспользовать (свой файл) |

**Вывод по лицензиям**: всё, что реально используется (three.js, Inter),
уже легально присутствует в SPA. Единственный проблемный актив — GLB с
неизвестной лицензией (§10, вопрос Q1).

## 9. Скриншоты

18 PNG в `docs/screenshots/legacy/` (имена `legacy-<screen>-<state>-<width>.png`,
1280×800 и 390×844, каждый ≤ 230 KB, суммарно 2.9 MB):

| Файл | Состояние |
|------|-----------|
| legacy-auth-login-1280 / -390 | Вход, 3D-модель металлическая |
| legacy-auth-login-error-1280 | Ошибка логина |
| legacy-auth-register-empty-1280 | Регистрация, пустая форма, wireframe-модель |
| legacy-auth-register-progress-1280 / -390 | 3 из 4 полей, «покраска» |
| legacy-auth-registered-success-1280 | Успех регистрации |
| legacy-library-empty-1280 / -390 | Пустая библиотека |
| legacy-library-cards-1280 / -390 | Карточки с SVG-превью |
| legacy-library-cards-3d-1280 | Карточки без превью → живые 3D-сцены |
| legacy-upload-drawer-1280 / -390 | Drawer с drop-zone |
| legacy-upload-pipeline-1280 | Pipeline на шаге «Загрузка» |
| legacy-upload-error-1280 / -390 | Ошибка валидации/загрузки |
| legacy-sidebar-collapsed-1280 | Свёрнутый sidebar |

## 10. Найденные дефекты и странности legacy (для решения в 3c.7b)

1. **Мёртвые ассеты**: Bootstrap, jQuery, site.css, `_HomeLayout.css` (дубль
   `home-dashboard.css` с битыми комментариями) — не используются views.
2. **Внешние запросы**: Google Fonts (Inter), placehold.co (avatar) — нарушают
   «без внешних запросов»; в SPA уже решено self-hosted.
3. **`load`-событие** страницы зависит от Google Fonts — наблюдался hang загрузки
   (на стенде: `load` не срабатывал >30 c при flaky сети).
4. **Bug `stopScene`**: `s.geometry.dispose()`/`s.material.dispose()`, но в
   `sceneMap` хранятся `{renderer, scene, rafId, onEnter, onLeave, model}` —
   при уходе карточки из viewport выбрасывается TypeError (анимация гаснет,
   renderer/canvas утекают).
5. **Мёртвый 3D в карточках**: backend всегда даёт SVG-превью → `startScene`
   не вызывается при нормальных данных.
6. **Мёртвые UI**: «Забыли пароль?», social-кнопки G/GH/D, «Перейти в модуль
   покраски/заказа», readonly input имени (без сохранения), `custom-checkbox`
   (в CSS, но в разметке отсутствует).
7. **Хак скрытия** свёрнутого sidebar: `font-size: 0` (скрины читают, AT видит).
8. **Захардкоженные данные**: «Алексей С.», «07» заказов, «Premium Dark Asset Hub» —
   демо-данные в разметке, не из API.
9. **Два разных `--text-muted`**: Auth `#97a0bb` vs Dashboard `#9ca4bc`.
10. **GLB 3.7 MB** в git-истории + неизвестная лицензия (TD-15).
