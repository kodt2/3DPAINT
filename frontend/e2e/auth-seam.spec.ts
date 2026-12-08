import { expect, test, type Page } from '@playwright/test';

/**
 * 3c.7b-2b: the 60% boundary (the .auth-panel left edge) is a clipping
 * line — since 3c.7b-2a the panel is the internal scroll container
 * (overflow: clip), and whatever is painted inside the panel is cut
 * there. The old layout kept the neon lamps (.auth-panel::before/::after)
 * and the card shadow (--shadow-card, blur 90px) inside the panel, so the
 * boundary read as a visible vertical seam on the dark background (max
 * pixel delta 71 at 1280x800; A/B: cyan lamp off -> 16, all decor off -> 4).
 *
 * The fix moves the lamps to the page-level .auth-lamps layer (clipped
 * only at the screen edges, so the glow crosses the boundary
 * continuously) and shrinks the card shadow to an auth-only token with a
 * 70px blur (78px on hover), so at the narrowest desktop width (1280px,
 * where the card sits 26px from the boundary) the remaining cut is
 * negligible.
 *
 * This guard pins the STRUCTURAL invariants of the fix — the exact
 * regression modes of the seam. It deliberately does not sample pixels:
 * the e2e stack has no PNG-decoder dependency (sharp is only transitive).
 * The canonical frames (docs/screenshots/3c7b2b-*.png, compare.html block
 * 14) are the visual reference.
 */

const SHADOW_BLUR_BUDGET_PX = 70;
const SHADOW_HOVER_BLUR_BUDGET_PX = 78;

/** The computed content/background-color of an element pseudo-element. */
async function pseudoStyle(
  page: Page,
  selector: string,
  pseudo: '::before' | '::after',
): Promise<{ content: string; backgroundColor: string } | null> {
  return page.evaluate(
    ([sel, p]) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const s = getComputedStyle(el as HTMLElement, p as string);
      return { content: s.content, backgroundColor: s.backgroundColor };
    },
    [selector, pseudo] as [string, string],
  );
}

/** The blur radius (px) of the first (outer, non-inset) box-shadow. */
async function outerShadowBlurPx(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const el = document.querySelector('.auth-shell');
    if (!el) return null;
    const shadow = getComputedStyle(el as HTMLElement).boxShadow;
    if (shadow === 'none') return 0;
    // "rgba(0, 0, 0, 0.55) 0px 35px 70px 0px, ..." -> drop the color tuple
    const afterColor = shadow.slice(shadow.indexOf(')') + 1).split(',')[0];
    const lengths = afterColor.match(/-?\d+(?:\.\d+)?px/g) ?? [];
    // box-shadow: <offset-x> <offset-y> <blur> <spread>
    return lengths.length >= 3 ? parseFloat(lengths[2]) : 0;
  });
}

test.describe('auth boundary seam (3c.7b-2b)', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/spa/login');
  });

  test('neon lamps live on the page level, not in the clipped panel', async ({ page }) => {
    await expect(page.locator('.auth-lamps')).toHaveCount(1);

    for (const pseudo of ['::before', '::after'] as const) {
      const s = await pseudoStyle(page, '.auth-lamps', pseudo);
      expect(s, `.auth-lamps${pseudo} must exist`).not.toBeNull();
      expect(s!.content, `.auth-lamps${pseudo} content`).toBe('""');
      expect(
        s!.backgroundColor,
        `.auth-lamps${pseudo} must carry a lamp color`,
      ).not.toBe('rgba(0, 0, 0, 0)');
    }

    for (const pseudo of ['::before', '::after'] as const) {
      const s = await pseudoStyle(page, '.auth-panel', pseudo);
      expect(
        s?.content ?? 'none',
        `.auth-panel${pseudo} must not carry a lamp (the panel is the clipping box)`,
      ).toBe('none');
    }
  });

  test('card shadow blur stays within the 3c.7b-2b budget (70px, 78px on hover)', async ({
    page,
  }) => {
    const rest = await outerShadowBlurPx(page);
    expect(rest, 'rest shadow blur').toBeLessThanOrEqual(SHADOW_BLUR_BUDGET_PX);

    await page.locator('.auth-shell').hover();
    await page.waitForTimeout(300); // the box-shadow transition is 0.25s
    const hover = await outerShadowBlurPx(page);
    expect(hover, 'hover shadow blur').toBeLessThanOrEqual(SHADOW_HOVER_BLUR_BUDGET_PX);
  });
});
