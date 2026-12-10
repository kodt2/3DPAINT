# Ассеты с подтверждённым правом использования

Реестр третьих/наследственных ассетов, по которым человек подтвердил право
использования до переноса в SPA (условие 3c.7b из ТЗ; ответы Q1–Q5 записаны
в `IMPLEMENTATION_PLAN.md`, 2026-12-01).

## `auth-object.glb` — 3D-модель декорации auth-экрана

| Поле | Значение |
|------|----------|
| Статус | **Проектный ассет (project-owned), использование подтверждено владельцем проекта (2026-12-01)** |
| Размер | 3 735 716 байт (≈3.7 MB) |
| Blob в истории | `4a69d0162ee525c032e96f814683d19fb498d9a7` |
| Путь в истории | `wwwroot/models/auth-object.glb` (коммит `0f9c868` «all old progress»); после переноса монолита — `legacy/monolith/wwwroot/models/auth-object.glb` |
| В рабочем дереве | **Удалён** шагом 3d.2 (коммит `eb96f53` — Razor UI убран); файл доступен из истории git для восстановления |
| glTF-блоки (по результатам 3c.7a, `LEGACY_UI.md` §6.1) | 2 меша; 1 PBR-материал `Spartan_Black_Shader`; в сцене `scale(10)`, emissive `#042730` @ интенсивности 0.45 |
| Атрибуция в истории | Коммит «all old progress» без атрибуции; до 3c.7b-1 лицензия считалась неизвестной (`LEGACY_UI.md` §8, вопрос Q1) |

### Условия дальнейшего использования

1. **3c.7b-1 (этот шаг):** модель в SPA **не** подключается — auth-экрен
   рендерит только плейсхолдер зоны сцены (`.auth-scene[data-auth-scene]`),
   3D-сцена появится в 3c.7b-4.
2. **3c.7b-4:** перед первым включением модель обязана быть оптимизирована
   с 3.7 MB до **≤ ~300 KB** (условие ТЗ 3c.7b), восстановлена из истории git
   в `frontend/public/models/` (или эквивалент), проверена на соответствие
   заявленным glTF-блокам и покрыта тестом загрузки.
3. Адаптивный менеджер качества сцены (FPS/DPR/battery/saveData/reduced-motion)
   описан в `PORT_PLAN.md` (P7) и реализуется в том же шаге.

### Оптимизация и использование в SPA (3c.7b-4, 2026-12-09)

| Шаг | Значение |
|---|---|
| Пайплайн | `frontend/scripts/optimize-auth-object.mjs` (dev-only): dedup/prune/weld → текстуры 1024 PNG → **512 WebP q82** → Meshopt-геометрия (`--check` сверяет контент-хэш с `src/generated/auth-model-version.ts`) |
| Размер | **3648 KB → 209 KB (−94.4%)**; текстуры 3153 KB → 85 KB (4 файла) |
| Исходник | только в истории git (`git show 0f9c868:wwwroot/models/auth-object.glb > .tmp/auth-object.glb`) |
| В сборке | `frontend/public/assets/models/auth-object.glb` (URL с `?v=<hash>`, `/assets/**` — immutable-кэш) |
| Статичный кадр | `frontend/public/assets/models/auth-scene-fallback.webp` (~9 KB, реальный кадр сцены; `npm run gen:auth-still`) |
| До/после | `docs/screenshots/3c7b4-glb-before-after.png` (`npm run compare:auth-object`) |
| Визуальная проверка | пиксельные метрики одинаковы для исходного и оптимизированного GLB (одна область: 464 vs 475 «ярких» пикселей, одинаковые p90/p99) |
