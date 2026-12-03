# Прототип флипа auth-карточки (3c.7b-1)

Разовый прототип `.tmp/flip-prototype/` (вне git) проверил подход переворота
гласс-карточки в **Chromium headless 1.65 (Playwright 1.65.1)** ДО вёрстки.
Структура прототипа 1:1 повторяет итоговую реализацию.

Файлы прототипа:

- `.tmp/flip-prototype/flip.html` — сам прототип (`?side=register` имитирует
  прямой заход на `/spa/register`);
- `.tmp/flip-prototype/check.mjs` — чек-лист (15 проверок, вывод в
  `.tmp/flip-prototype/out/results.json` + скриншоты);
- `.tmp/flip-prototype/probe-midflip.mjs` — пофреймовая проверка blur во время
  переворота;
- `.tmp/flip-prototype/analyze.mjs` — количественный анализ контрольных кадров.

Запуск: `cd frontend && node ../.tmp/flip-prototype/check.mjs`.

## Решение по `backdrop-filter` (главный риск)

**Blur живёт на неподвижной подложке, а не внутри 3D-слоя.**

```
.auth-shell   — статичная гласс-подложка: border, background,
                -webkit-backdrop-filter / backdrop-filter: blur(18px),
                box-shadow. transform — НИКОГДА.
.auth-flip    — 3D-слой: preserve-3d, perspective: 1600px,
                transition: transform .65s cubic-bezier(.25,.8,.25,1),
                transform: rotateY(0 | 180deg).
.auth-face    — две грани в общей ячейке CSS-grid (grid-area: 1/1):
                высота карточки = высоте самой высокой грани → не прыгает.
                -webkit-backface-visibility: hidden; backface-visibility: hidden.
```

Результаты (Chromium headless, 1280×800):

| Проверка | Результат |
|---|---|
| blur подложки во время флипа (16 кадров по 40 мс) | `backdrop-filter: blur(18px)` и `transform: none` на каждом кадре; пиксели стекла отличаются от версии без blur на каждом кадре → **мигания нет** |
| высота карточки до/после флипа (грани разной высоты) | `608.5px = 608.5px` — стабильна (grid-стек граней) |
| hit-test скрытой грани (режим login, инпут register-грани) | `elementFromPoint` не попадает в скрытую грань; `backface-visibility: hidden` |
| `inert` + `aria-hidden` скрытой грани | 8 нажатий Tab не выходят за видимую грань; disabled-кнопки соцсетей не фокусируются |
| фокус после переворота | первое поле видимой грани (`document.activeElement = r-name`) |
| `aria-live` | «Регистрация» / «Вход» после переворота |
| прямой заход на `/register` | `rotateY(180deg)` уже в первых кадрах (без анимации): transition включается только после первого `requestAnimationFrame` (класс `.is-ready`) |
| `prefers-reduced-motion: reduce` | вращения нет вообще (`transform: none` на всех кадрах 50/150/300 мс), кроссфейд граней opacity 1→0 / 0→1 |

**Контрольный (отрицательный) кейс** — `backdrop-filter` у дочернего элемента
*внутри* `preserve-3d` (паттерн, который избегаем): в этой сборке Chromium blur
рендерится в покое и на обеих гранях (lumaStd центра ≈ 41 до и ≈ 40.6 после),
но зависимость от такого поведения не принимается: в Chromium исторически
`backdrop-filter` внутри трансформируемых 3D-контекстов рендерится нестабильно
(см. webkit/chromium issue tracker по backdrop-filter + transform-style:
preserve-3d). Поэтому blur закреплён за неподвижной подложкой.

## Тайминги и easing — из старого CSS (LEGACY_UI.md §5)

- карточка: `transition: transform .65s cubic-bezier(.25,.8,.25,1)` (legacy:
  `#authBox.flipping`), `rotateY(180deg)`; legacy снимал класс `flipping`
  через ~680 мс;
- pill переключателя: `transform .38s ease` (legacy `#togglePill`);
- hero-текст: fade/blur 350 мс, смена текста на ~180 мс (legacy
  `animateHeroText`, класс `is-switching`).

Замечание: easing `cubic-bezier(.25,.8,.25,1)` сильно «втягивающий» — к
~120 мс карточка уже проходит ~88°; mid-flip-кадр для скриншотов снимать на
~100–130 мс после клика.

## Что перенесено в реализацию

1. `.auth-shell` (статичный blur) / `.auth-flip` (3D) / `.auth-face` (grid-стек,
   backface hidden) — как в прототипе.
2. Transition gated классом `.is-ready` (добавляется после первого rAF) →
   прямая ссылка на `/spa/register` рендерится перевёрнутой без анимации.
3. Скрытая грань: `inert` + `aria-hidden`; после переворота фокус на первое
   поле видимой грани; `aria-live="polite"` объявляет «Регистрация» / «Вход».
4. `prefers-reduced-motion`: без вращения, кроссфейд opacity 200 мс.
5. `perspective: 1600px` на 3D-слое; высота карточки = самой высокой грани
   (грань регистрации выше грани входа — высота стабильна в обе стороны).
