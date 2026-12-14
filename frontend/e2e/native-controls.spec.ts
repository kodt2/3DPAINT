import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { buildCubeGlb } from '../src/test/glbfactory';
import {
  openViewer,
  registerViaUi,
  uniqueLogin,
  uploadGlbBuffer,
  waitForDrawn,
} from './helpers';

/**
 * Native form controls are readable in the dark theme (step 6.5c-2, TD-62).
 *
 * The reported bug: the version dropdown in the viewer was white with white
 * text. Root cause: `.viewer-version select` referenced `--surface-raised` and
 * `--border`, two tokens that never existed, so the background silently fell
 * back to the UA default while the colour stayed light — an invisible option
 * list. The fix is one shared layer for every native control
 * (src/index.css, "native form controls"), and this spec is the runtime proof:
 *
 *   1. On every real screen that has native controls (viewer with versions,
 *      paint panel, upload panel, login, register) each control's *computed*
 *      color/background-color pair is measured and must pass WCAG AA
 *      (>= 4.5:1), with the background composited over its ancestors when it
 *      has alpha;
 *   2. `color-scheme` must be `dark` on the control itself, otherwise Chromium
 *      paints the popup/picker light while the text stays light;
 *   3. axe-core finds zero serious/critical violations on those screens.
 *
 * Limitation, stated honestly: the popup list of a native <select> is drawn by
 * the browser's own widget layer, not by the DOM — Playwright cannot query it
 * and headless Chromium does not composite it into screenshots. We therefore
 * check the styles that *drive* that popup (`option`/`optgroup`
 * background-color + color, `color-scheme` on the select) and keep a manual
 * screenshot check (reports/6.5c-2, `.tmp/select-open.png`). Firefox and
 * Safari were not checked; the rules use `appearance: none` + explicit
 * background/color, which those engines honour for the closed box and for the
 * `option` rows.
 */

const A11Y_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

type Painted = {
  tag: string;
  type: string;
  text: string;
  color: string;
  background: string;
  colorScheme: string;
  fontSize: string;
  fontWeight: string;
  label: string;
};

/** Parse "rgb(…)"/"rgba(…)" into [r, g, b, a]. */
function parseColor(value: string): [number, number, number, number] | null {
  const rgb = /^rgba?\(([^)]+)\)/.exec(value.trim());
  if (!rgb) return null;
  const parts = rgb[1].split(/[ ,/]+/).filter(Boolean).map(Number);
  if (parts.some(Number.isNaN)) return null;
  return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
}

/** WCAG 2.1 contrast ratio between two opaque colours. */
function contrast(foreground: [number, number, number], background: [number, number, number]): number {
  const channel = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = (c: [number, number, number]): number =>
    0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
  const a = lum(foreground);
  const b = lum(background);
  const [hi, lo] = a >= b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

/** Composite a possibly translucent colour over an opaque one. */
function over(
  top: [number, number, number, number],
  bottom: [number, number, number],
): [number, number, number] {
  const a = top[3];
  return [
    Math.round(top[0] * a + bottom[0] * (1 - a)),
    Math.round(top[1] * a + bottom[1] * (1 - a)),
    Math.round(top[2] * a + bottom[2] * (1 - a)),
  ];
}

/**
 * Every native control visible on the page, with the colours Chromium
 * actually resolved (including a composite of translucent backgrounds).
 */
async function paintedControls(page: Page): Promise<Painted[]> {
  return page.evaluate(() => {
    const describe = (el: Element): string => {
      const name =
        el.getAttribute('aria-label') ||
        el.getAttribute('name') ||
        el.getAttribute('data-testid') ||
        el.closest('[class]')?.className ||
        '';
      return `${el.tagName.toLowerCase()}[${el.getAttribute('type') ?? '-'}]${name ? ` (${String(name).slice(0, 40)})` : ''}`;
    };
    const toRgba = (value: string): [number, number, number, number] => {
      const m = /^rgba?\(([^)]+)\)/.exec(value);
      if (!m) return [0, 0, 0, 0];
      const p = m[1]
        .split(/[ ,/]+/)
        .filter(Boolean)
        .map(Number);
      return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    };
    /** The first opaque background up the tree (so alpha is composited). */
    const stack = (el: Element): Array<[number, number, number, number]> => {
      const layers: Array<[number, number, number, number]> = [];
      for (let node: Element | null = el; node; node = node.parentElement) {
        const bg = toRgba(getComputedStyle(node).backgroundColor);
        if (bg[3] > 0) {
          layers.push(bg);
          if (bg[3] === 1) break;
        }
      }
      return layers;
    };
    const elements = [
      ...document.querySelectorAll(
        'select, option, optgroup, textarea, input:not([type=hidden]):not([type=file])',
      ),
    ].filter((el) => {
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0;
    });
    return elements.map((el) => {
      const style = getComputedStyle(el);
      const layers = stack(el);
      const base: [number, number, number, number] = layers.at(-1) ?? [13, 13, 18, 1];
      // Composite every translucent layer over the first opaque one, from the
      // far parent down to the element itself.
      let composited: [number, number, number] = [base[0], base[1], base[2]];
      for (const layer of layers.slice(0, -1).reverse()) composited = [
        Math.round(layer[0] * layer[3] + composited[0] * (1 - layer[3])),
        Math.round(layer[1] * layer[3] + composited[1] * (1 - layer[3])),
        Math.round(layer[2] * layer[3] + composited[2] * (1 - layer[3])),
      ];
      return {
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') ?? '-',
        text: describe(el),
        color: style.color,
        background: `rgb(${composited.join(', ')})`,
        colorScheme: style.colorScheme,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        label: el.getAttribute('aria-label') ?? '',
      };
    });
  });
}

/** Measure every painted control and fail with the offending pairs. */
async function expectReadableControls(page: Page, screen: string): Promise<number> {
  const controls = await paintedControls(page);
  expect(controls.length, `${screen}: no native controls found to measure`).toBeGreaterThan(0);
  const failures: string[] = [];
  for (const control of controls) {
    const fg = parseColor(control.color);
    const bg = parseColor(control.background);
    if (!fg || !bg) {
      failures.push(`${screen}: cannot parse colours of ${control.text} (${control.color} on ${control.background})`);
      continue;
    }
    const foreground = over(fg, [bg[0], bg[1], bg[2]]);
    const ratio = contrast(foreground, [bg[0], bg[1], bg[2]]);
    const large =
      parseFloat(control.fontSize) >= 24 ||
      (parseFloat(control.fontSize) >= 18.67 && Number(control.fontWeight) >= 700);
    const floor = large ? 3 : 4.5;
    if (ratio < floor) {
      failures.push(
        `${screen}: ${control.text} — ${control.color} on ${control.background} = ${ratio.toFixed(2)}:1 (< ${floor}:1)`,
      );
    }
    // A light control on a light-scheme popup is exactly the reported bug:
    // Chromium paints the popup from color-scheme, so it must be dark here.
    if (control.colorScheme !== 'dark') {
      failures.push(`${screen}: ${control.text} has color-scheme «${control.colorScheme}», expected «dark»`);
    }
  }
  expect(failures, failures.join('\n')).toEqual([]);
  return controls.length;
}

async function seriousViolations(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
  return results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map(
      (v) =>
        `${v.id} (${v.impact}): ${v.nodes.length} node(s) — ${v.nodes[0]?.target.join(' ') ?? ''}`,
    );
}

/** Login → register → upload one model → viewer with versions and paint panel. */
async function openPaintedViewer(
  page: Page,
  options: { paint?: boolean; withVersion?: boolean } = {},
): Promise<void> {
  const login = uniqueLogin('controls');
  await registerViaUi(page, login);
  // registerViaUi does not wait; without this the upload is unauthenticated.
  await expect(page).toHaveURL(/\/spa\/library/);
  const model = await uploadGlbBuffer(
    page,
    'controls.glb',
    buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true }),
  );
  await openViewer(page, model.id);
  await waitForDrawn(page);
  if (options.paint) {
    await page.getByRole('button', { name: 'Рисовать' }).click();
    await expect(page.getByRole('heading', { name: 'Рисование' })).toBeVisible();
  }
}

test.describe('native controls: readable in the dark theme (TD-62)', () => {
  test('login and register forms', async ({ page }) => {
    await page.goto('/spa/login');
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    const onLogin = await expectReadableControls(page, 'login');
    expect(await seriousViolations(page)).toEqual([]);

    await page.goto('/spa/register');
    await expect(page.getByRole('button', { name: 'Зарегистрироваться' })).toBeVisible();
    const onRegister = await expectReadableControls(page, 'register');
    // Both faces live in the DOM (the hidden one is inert), so compare only
    // "there are controls to measure" and check the register-only date input
    // explicitly — the field type that used to need its own picker styling.
    expect(onLogin).toBeGreaterThanOrEqual(3);
    expect(onRegister).toBeGreaterThanOrEqual(3);
    const date = page.locator('.auth-input[type=date]').first();
    await expect(date).toBeAttached();
    const dateColors = await date.evaluate((el) => {
      const style = getComputedStyle(el);
      return { color: style.color, background: style.backgroundColor, scheme: style.colorScheme };
    });
    expect(dateColors.scheme).toBe('dark');
    const dateFg = parseColor(dateColors.color);
    const dateBg = parseColor(dateColors.background);
    expect(dateFg && dateBg).toBeTruthy();
    expect(contrast(dateFg!, [dateBg![0], dateBg![1], dateBg![2]])).toBeGreaterThanOrEqual(4.5);
    expect(await seriousViolations(page)).toEqual([]);
  });

  test('viewer: the version dropdown and its option rows are dark on dark', async ({ page }) => {
    await openPaintedViewer(page);
    const select = page.getByRole('combobox', { name: 'Версия модели' });
    await expect(select).toBeVisible();

    // The exact bug: a light colour on a light background (the old rule used
    // two tokens that did not exist, so the background was the UA default).
    const colours = await select.evaluate((el) => {
      const style = getComputedStyle(el);
      const options = [...el.querySelectorAll('option')].map((option) => {
        const row = getComputedStyle(option);
        return { color: row.color, background: row.backgroundColor };
      });
      return { color: style.color, background: style.backgroundColor, options };
    });
    expect(colours.options.length).toBeGreaterThan(0);
    for (const row of colours.options) {
      // option rows: an explicit pair, never `rgba(0, 0, 0, 0)`.
      expect(row.background).not.toBe('rgba(0, 0, 0, 0)');
      const fg = parseColor(row.color);
      const bg = parseColor(row.background);
      expect(fg && bg, `option row without resolvable colours: ${row.color} on ${row.background}`).toBeTruthy();
      expect(contrast(fg!, [bg![0], bg![1], bg![2]])).toBeGreaterThanOrEqual(4.5);
    }

    const measured = await expectReadableControls(page, 'viewer');
    expect(measured).toBeGreaterThan(0);
    expect(await seriousViolations(page)).toEqual([]);
  });

  test('paint panel: colour, range and number controls', async ({ page }) => {
    await openPaintedViewer(page, { paint: true });
    // `input[type=color]`/`[type=range]` are the panel's own natives.
    expect(await page.locator('.paint-panel input[type=color]').count()).toBeGreaterThan(0);
    expect(await page.locator('.paint-panel input[type=range]').count()).toBeGreaterThan(0);
    await expectReadableControls(page, 'paint panel');
    expect(await seriousViolations(page)).toEqual([]);
  });

  test('upload panel: the file input and its button are readable', async ({ page }) => {
    const login = uniqueLogin('controls-up');
    await registerViaUi(page, login);
    await page.getByRole('button', { name: /Загрузить/ }).first().click();
    // The native input is visually hidden behind a styled trigger (it stays
    // focusable), so it is measured directly rather than as a "visible"
    // control — a UA-styled hidden input is still keyboard reachable.
    const input = page.locator('input[type=file]').first();
    await expect(input).toBeAttached();
    const fileInput = await input.evaluate((el) => {
      const style = getComputedStyle(el);
      const button = getComputedStyle(el, '::file-selector-button');
      return {
        color: style.color,
        scheme: style.colorScheme,
        buttonColor: button.color,
        buttonBackground: button.backgroundColor,
      };
    });
    // Both the input text and its ::file-selector-button must resolve to the
    // field tokens (a UA default here would be white-on-white again).
    expect(fileInput.scheme).toBe('dark');
    expect(fileInput.buttonBackground).not.toBe('rgba(0, 0, 0, 0)');
    const fg = parseColor(fileInput.buttonColor);
    const bg = parseColor(fileInput.buttonBackground);
    expect(fg && bg).toBeTruthy();
    expect(contrast(fg!, [bg![0], bg![1], bg![2]])).toBeGreaterThanOrEqual(4.5);
    expect(await seriousViolations(page)).toEqual([]);
  });

  test('dark scrollbars and placeholder tokens are wired to the palette', async ({ page }) => {
    await page.goto('/spa/login');
    const scrollbar = await page.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      return {
        color: root.scrollbarColor,
        width: root.scrollbarWidth,
        scheme: root.colorScheme,
      };
    });
    expect(scrollbar.scheme).toBe('dark');
    expect(scrollbar.width).toBe('thin');
    expect(scrollbar.color).not.toBe('auto');

    // The placeholder colour is a token, not a UA default.
    const placeholder = await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('input');
      if (!input) return null;
      const root = getComputedStyle(document.documentElement);
      return {
        token: root.getPropertyValue('--field-placeholder').trim(),
        fieldBg: root.getPropertyValue('--field-bg').trim(),
      };
    });
    expect(placeholder?.token).toMatch(/^#[0-9a-f]{6}$/i);
    expect(placeholder?.fieldBg).toMatch(/^#[0-9a-f]{6}$/i);
  });

  test('the library adds no unstyled native control and stays axe-clean', async ({ page }) => {
    // Guards the "every screen" claim on the densest page (cards, badges,
    // pagination): cards use <button>/<a> only, so the check is that the page
    // introduces no native control we forgot to tokenise and no violations.
    const login = uniqueLogin('controls-lib');
    await registerViaUi(page, login);
    await expect(page).toHaveURL(/\/spa\/library/);
    await uploadGlbBuffer(page, 'controls-lib.glb', buildCubeGlb({ withUv: true, withMaterial: true }));
    await page.reload(); // the list is fetched on mount, not pushed
    await expect(page.locator('ul.library-grid > *').first()).toBeVisible({ timeout: 60_000 });
    const natives = await paintedControls(page);
    expect(natives, natives.map((n) => n.text).join(', ')).toEqual([]);
    expect(await seriousViolations(page)).toEqual([]);
  });
});
