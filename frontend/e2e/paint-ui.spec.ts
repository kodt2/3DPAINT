import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { buildCubeGlb } from '../src/test/glbfactory';
import {
  apiHeaders,
  openViewer,
  registerViaUi,
  uniqueLogin,
  uploadGlbBuffer,
  waitForDrawn,
  waitForTerminalStatus,
} from './helpers';

/**
 * Paint interface (step 6.5c-2, TD-60 / ADR 0010 поправка 6.5c-2).
 *
 * The rule this spec enforces: in paint mode the SCENE owns the content area
 * and the brush panel never covers the middle of the canvas — not on a laptop,
 * not on a tablet, not on a phone. It also pins the things that make the mode
 * usable: fixed version, undo/redo/save always reachable, the unsaved marker,
 * the keyboard shortcuts and the brush cursor.
 *
 * Geometry, not screenshots: the panel and canvas rectangles are compared, so
 * a future restyle that turns the panel back into an overlay fails here even if
 * the page still looks plausible in a frame.
 */
const DESKTOP = { width: 1280, height: 800 };
const TABLET = { width: 768, height: 1024 };
const MOBILE = { width: 390, height: 844 };

type Box = { x: number; y: number; width: number; height: number };

function intersects(a: Box, b: Box): boolean {
  return (
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
  );
}

/** The central half of the canvas: the part a user must be able to draw on. */
function centreOf(box: Box): Box {
  return {
    x: box.x + box.width * 0.25,
    y: box.y + box.height * 0.25,
    width: box.width * 0.5,
    height: box.height * 0.5,
  };
}

async function enterPaintMode(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  const login = uniqueLogin('paint-ui');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);
  const model = await uploadGlbBuffer(
    page,
    'paint-ui.glb',
    buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true, markerTexture: true }),
  );
  expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');
  await openViewer(page, model.id);
  await waitForDrawn(page);
  await page.getByRole('button', { name: 'Рисовать' }).click();
  const panel = page.getByRole('region', { name: 'Панель рисования' });
  await expect(panel).toBeVisible();
  const canvas = page.locator('.viewer-canvas-wrap canvas');
  await canvas.waitFor({ state: 'visible', timeout: 60_000 });
  return { panel, canvas, model };
}

async function cleanup(page: Page, id: string) {
  await page.request.delete(`${process.env.E2E_BASE_URL ?? 'http://localhost:8080'}/api/models/${id}`, {
    headers: await apiHeaders(page),
  });
}

test.describe('stroke diagnostics (6.5c-3c)', () => {
  test('a dragged stroke is recorded dab by dab and the JSON replays', async ({ page }) => {
    test.setTimeout(180_000);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const { panel, canvas, model } = await enterPaintMode(page, DESKTOP);
    // The recorder is opt-in: with ?paintDebug=1 the viewer reloads with it on.
    await page.goto(page.url().replace(/\?.*$/, '') + '?paintDebug=1');
    await canvas.waitFor({ state: 'visible', timeout: 60_000 });
    await page.getByRole('button', { name: 'Рисовать' }).click();
    await expect(panel.getByTestId('paint-debug-panel')).toBeVisible();

    const box = (await canvas.boundingBox())!;
    const y = box.y + box.height * 0.5;
    await page.mouse.move(box.x + box.width * 0.5, y);
    await page.mouse.down();
    for (let step = 1; step <= 20; step += 1) {
      await page.mouse.move(box.x + box.width * (0.5 + step * 0.01), y + step);
    }
    await page.mouse.up();

    // A stroke is a SEQUENCE of dabs: the old inline-callback bug stopped after
    // the pointerdown dab, which this assertion now catches.
    const dots = await page.locator('[data-testid="paint-debug-overlay"] circle').count();
    expect(dots).toBeGreaterThan(5);

    await panel.getByRole('button', { name: 'Скопировать диагностику последнего штриха' }).click();
    const json = await page.evaluate(() => navigator.clipboard.readText());
    const parsed = JSON.parse(json);
    expect(parsed.version).toBe(1);
    expect(parsed.stroke.dabs.length).toBe(dots);
    expect(parsed.stroke.dabs.length).toBeGreaterThan(5);
    expect(parsed.stroke.textures).toBeTruthy();
    expect(JSON.stringify(parsed)).not.toContain('data:image');

    await cleanup(page, model.id);
  });
});

test.describe('paint mode layout (6.5c-2)', () => {
  test('desktop: the panel is a column beside the scene and never covers its centre', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const { panel, canvas, model } = await enterPaintMode(page, DESKTOP);

    const panelBox = (await panel.boundingBox()) as Box;
    const canvasBox = (await canvas.boundingBox()) as Box;
    expect(panelBox).not.toBeNull();
    expect(intersects(panelBox, canvasBox)).toBe(false);
    expect(intersects(panelBox, centreOf(canvasBox))).toBe(false);

    // A side column, not a strip: 280–320 px, and the scene keeps the rest of
    // the row (the info column is gone in paint mode).
    const rowBox = (await page.locator('.viewer-body-paint').boundingBox()) as Box;
    expect(panelBox.width).toBeGreaterThanOrEqual(279);
    expect(panelBox.width).toBeLessThanOrEqual(321);
    expect(canvasBox.width + panelBox.width).toBeGreaterThan(rowBox.width * 0.9);
    expect(canvasBox.width).toBeGreaterThan(rowBox.width * 0.6);
    // The panel is to the right of the scene, roughly top-aligned.
    expect(panelBox.x).toBeGreaterThanOrEqual(canvasBox.x + canvasBox.width);
    expect(Math.abs(panelBox.y - canvasBox.y)).toBeLessThan(8);

    // The mode that owns the pointer is explicit and the version is pinned.
    await expect(panel.getByRole('button', { name: 'Кисть' })).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.getByRole('button', { name: 'Камера' })).toHaveAttribute('aria-pressed', 'false');
    // Fresh model, no versions yet: the label says so instead of "версия 0".
    await expect(
      panel.getByText(/Редактируется: (последняя версия|версия \d+ \(последняя\))/),
    ).toBeVisible();
    const selector = page.getByRole('combobox', { name: 'Версия модели' });
    await expect(selector).toBeDisabled();

    // Collapse keeps the essentials and gives the width back to the scene.
    await panel.getByRole('button', { name: 'Свернуть настройки' }).click();
    await expect(panel.getByRole('button', { name: 'Развернуть настройки' })).toBeVisible();
    const railBox = (await panel.boundingBox()) as Box;
    expect(railBox.width).toBeLessThan(90);
    const widenedCanvas = (await canvas.boundingBox()) as Box;
    expect(widenedCanvas.width).toBeGreaterThan(canvasBox.width);
    await expect(panel.getByRole('button', { name: 'Сохранить' })).toBeAttached();
    await panel.getByRole('button', { name: 'Развернуть настройки' }).click();

    // No horizontal overflow, no serious axe findings in the mode.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    const serious = results.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes[0]?.target.join(' ')}`);
    expect(serious).toEqual([]);

    await cleanup(page, model.id);
  });

  test('desktop: the brush cursor follows the size and the shortcuts undo/redo', async ({ page }) => {
    test.setTimeout(180_000);
    const { panel, model } = await enterPaintMode(page, DESKTOP);

    const canvasBox = (await page.locator('.viewer-canvas-wrap canvas').boundingBox()) as Box;
    const centre = { x: canvasBox.x + canvasBox.width / 2, y: canvasBox.y + canvasBox.height / 2 };

    // The ring exists only while the pointer is over the scene.
    await page.mouse.move(centre.x - 120, centre.y);
    const small = page.getByTestId('paint-cursor-ring');
    await expect(small).toBeVisible();
    const smallWidth = parseFloat((await small.boundingBox())!.width.toFixed(1));

    await panel.getByRole('slider').first().fill('64');
    await page.mouse.move(centre.x + 120, centre.y);
    const largeWidth = parseFloat((await small.boundingBox())!.width.toFixed(1));
    expect(largeWidth).toBeGreaterThan(smallWidth);

    // A stroke: unsaved marker, then Ctrl+Z clears it, Ctrl+Shift+Z puts it back.
    await page.mouse.move(canvasBox.x + canvasBox.width * 0.4, centre.y);
    await page.mouse.down();
    for (let x = canvasBox.x + canvasBox.width * 0.4; x < canvasBox.x + canvasBox.width * 0.6; x += 8) {
      await page.mouse.move(x, centre.y);
    }
    await page.mouse.up();
    await expect(panel.getByText('Есть несохранённые изменения')).toBeVisible();

    // The shortcuts move the undo/redo stacks (that is what they promise);
    // «несохранённые» stays until a save, because the canvas differs from the
    // stored version either way.
    const redo = panel.getByRole('button', { name: 'Повторить' });
    await expect(redo).toBeDisabled();
    await page.keyboard.press('Control+z');
    await expect(redo).toBeEnabled();
    await page.keyboard.press('Control+Shift+z');
    await expect(redo).toBeDisabled();
    await page.keyboard.press('Control+z');
    await expect(redo).toBeEnabled();
    await page.keyboard.press('Control+y');
    await expect(redo).toBeDisabled();

    // Leaving the mode un-pins the version selector.
    await page.getByRole('button', { name: 'Закончить рисование' }).click();
    await expect(page.getByRole('combobox', { name: 'Версия модели' })).toBeEnabled();
    await expect(page.locator('[data-testid=paint-cursor-ring]')).toHaveCount(0);

    await cleanup(page, model.id);
  });

  for (const [name, viewport] of [
    ['tablet', TABLET],
    ['mobile', MOBILE],
  ] as const) {
    test(`${name}: the panel is a bottom sheet under the scene, nothing overlaps`, async ({ page }) => {
      test.setTimeout(180_000);
      const { panel, canvas, model } = await enterPaintMode(page, viewport);

      const panelBox = (await panel.boundingBox()) as Box;
      const canvasBox = (await canvas.boundingBox()) as Box;
      expect(intersects(panelBox, canvasBox)).toBe(false);
      expect(intersects(panelBox, centreOf(canvasBox))).toBe(false);
      // Below the scene, full width of the content column.
      expect(panelBox.y).toBeGreaterThanOrEqual(canvasBox.y + canvasBox.height - 1);
      expect(panelBox.width).toBeGreaterThan(canvasBox.width * 0.9);
      // The sheet never eats the scene: it keeps at least half the short side.
      expect(panelBox.height).toBeLessThanOrEqual(canvasBox.height * 1.4);

      // Essentials are one tap away on a phone too.
      for (const label of ['Сохранить', 'Отменить', 'Повторить', 'Камера']) {
        await expect(panel.getByRole('button', { name: label })).toBeVisible();
      }

      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(0);

      await cleanup(page, model.id);
    });
  }

  test('the camera tool gives the pointer back without leaving the mode', async ({ page }) => {
    test.setTimeout(180_000);
    const { panel, model } = await enterPaintMode(page, DESKTOP);

    await panel.getByRole('button', { name: 'Камера' }).click();
    await expect(panel.getByRole('button', { name: 'Камера' })).toHaveAttribute('aria-pressed', 'true');
    // No brush ring in camera mode: the pointer rotates the model instead.
    const box = (await page.locator('.viewer-canvas-wrap canvas').boundingBox()) as Box;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator('[data-testid=paint-cursor-ring]')).toHaveCount(0);
    // Dragging in camera mode must not create an unsaved stroke.
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect(panel.getByText('Есть несохранённые изменения')).toBeHidden();

    await cleanup(page, model.id);
  });
});
