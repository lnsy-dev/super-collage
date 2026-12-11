import { test, expect } from '@playwright/test';
import { clearIndexedDB, createProject } from './helpers.js';

test.beforeEach(async ({ page }) => {
  await clearIndexedDB(page);
});

/** Set a Mix Ink dialog slider by palette hex and fire its input event. */
async function setInkSlider(page, hex, value) {
  await page.evaluate(({ hex, value }) => {
    const slider = document.querySelector(`.bucket-ink-row input[data-hex="${hex}"]`);
    slider.value = String(value);
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  }, { hex, value });
}

/** The persisted 'risoColors' setting entry (or undefined). */
async function savedInkSetting(page, name) {
  return page.evaluate(async (name) => {
    const { DB } = await import('/src/app/db.js');
    return ((await DB.getSetting('risoColors'))?.value || []).find(c => c.name === name);
  }, name);
}

/** Wait for the paint bucket's flood fill to land as a Color Layer. */
async function waitForColorLayerCount(page, n) {
  await page.waitForFunction((n) => {
    return window.State.layers.length === n
      && document.querySelectorAll('#layer-list .layer-row').length === n
      && window.State.layers.every(l => l._processedCanvas);
  }, n, { timeout: 15000 });
}

/** Click the overlay canvas at a page-space point (see color-layer.spec.js). */
async function bucketClick(page, px, py) {
  const pos = await page.evaluate(async ({ px, py }) => {
    const { CANVAS_PAD } = await import('/src/app/constants.js');
    const z = window.State.zoom;
    return { x: (px + CANVAS_PAD) * z, y: (py + CANVAS_PAD) * z };
  }, { px, py });
  await page.locator('#interaction-overlay').click({ position: { x: pos.x, y: pos.y } });
}

async function deselectAll(page) {
  await page.evaluate(() => { window.State.selectedId = null; window.State.selectedIds = []; });
}

test.describe('Edit a saved mixed ink', () => {
  test('double-click re-opens the mixer with the ink settings; saving updates every instance', async ({ page }) => {
    await createProject(page, 'Edit Mixed Ink');

    // Mix blue 100% + neon pink 100% (black to 0), name it, save it.
    await page.click('.color-swatch-add');
    await expect(page.locator('#paint-bucket-dialog')).toBeVisible();
    await setInkSlider(page, '#010101', 0);
    await setInkSlider(page, '#0078bf', 100);
    await setInkSlider(page, '#ff48b0', 100);
    await page.locator('#bucket-ink-name').fill('Purple Sky');
    await page.click('#btn-bucket-save-mix');
    const oldHex = (await savedInkSetting(page, 'Purple Sky'))?.hex;
    expect(oldHex, 'the mix saved under Purple Sky').toBeTruthy();

    // The saved mixed ink is marked in the palette strip.
    await expect(page.locator(`.color-swatch[data-color="${oldHex}"][data-mixed="1"]`)).toHaveCount(1);

    // Print two Color Layers with that ink: fill twice, deselecting between
    // fills so the second click spawns a new layer instead of merging.
    await page.click('.tool-btn[data-tool="paint-bucket"]');
    await bucketClick(page, 400, 400);
    await waitForColorLayerCount(page, 1);
    await deselectAll(page);
    await bucketClick(page, 1200, 900);
    await waitForColorLayerCount(page, 2);

    // Double-click the mixed ink swatch: the Mix Ink window re-opens in
    // edit mode, pre-loaded with the ink's name and recipe.
    await page.locator(`.color-swatch[data-color="${oldHex}"]`).dblclick();
    await expect(page.locator('#paint-bucket-dialog')).toBeVisible();
    await expect(page.locator('#paint-bucket-dialog .dialog-title')).toHaveText('Edit Ink');
    await expect(page.locator('#bucket-ink-name')).toHaveValue('Purple Sky');
    const sliders = await page.evaluate(() => Object.fromEntries(
      [...document.querySelectorAll('.bucket-ink-slider')].map(s => [s.dataset.hex, Number(s.value)]),
    ));
    expect(sliders['#0078bf']).toBe(100);
    expect(sliders['#ff48b0']).toBe(100);
    await expect(page.locator('#bucket-mix-hex')).toHaveText(oldHex.toUpperCase());

    // Edit the recipe: black joins the mix at 30%. Saving updates the
    // palette entry under the same name…
    await setInkSlider(page, '#010101', 30);
    await page.click('#btn-bucket-save-mix');
    await expect(page.locator('#paint-bucket-dialog')).toBeHidden();

    const saved = await savedInkSetting(page, 'Purple Sky');
    const newHex = saved?.hex;
    expect(newHex, 'the edited mix recomputed its hex').toBeTruthy();
    expect(newHex.toUpperCase()).not.toBe(oldHex.toUpperCase());
    expect(saved?.inks).toEqual({ '#010101': 30, '#0078bf': 100, '#ff48b0': 100 });
    const setting = await page.evaluate(async () => {
      const { DB } = await import('/src/app/db.js');
      return (await DB.getSetting('risoColors'))?.value || [];
    });
    expect(setting.some(c => c.hex.toUpperCase() === oldHex.toUpperCase())).toBe(false);

    // …the palette strip swaps the swatch (still marked as a mixed ink)…
    await expect(page.locator(`.color-swatch[data-color="${newHex}"][data-mixed="1"]`)).toHaveCount(1);
    await expect(page.locator(`.color-swatch[data-color="${oldHex}"]`)).toHaveCount(0);

    // …and every layer printing the ink follows: live state, IndexedDB
    // records and the project palette.
    const recipe = { '#010101': 30, '#0078bf': 100, '#ff48b0': 100 };
    await page.waitForFunction(({ newHex, recipe }) => {
      const ok = window.State.layers.length === 2 && window.State.layers.every(l =>
        l.color === newHex
        && l.mixedInks
        && Object.keys(recipe).every(h => l.mixedInks[h] === recipe[h]));
      if (!ok) return false;
      const project = window.State.project;
      return project.colors.some(c => c.hex === newHex && c.name === 'Purple Sky');
    }, { newHex, recipe });
    const recs = await page.evaluate(async () => {
      const { DB } = await import('/src/app/db.js');
      return Promise.all(window.State.layers.map(l => DB.get('layers', l.id)));
    });
    expect(recs.length).toBe(2);
    for (const rec of recs) {
      expect(rec.color).toBe(newHex);
      expect(rec.mixedInks).toEqual(recipe);
    }
  });

  test('Cancel in edit mode discards the slider edits and keeps the saved ink', async ({ page }) => {
    await createProject(page, 'Edit Mixed Ink Cancel');

    await page.click('.color-swatch-add');
    await setInkSlider(page, '#010101', 0);
    await setInkSlider(page, '#0078bf', 100);
    await setInkSlider(page, '#ff48b0', 100);
    await page.locator('#bucket-ink-name').fill('Purple Sky');
    await page.click('#btn-bucket-save-mix');
    const oldHex = (await savedInkSetting(page, 'Purple Sky'))?.hex;
    const before = await savedInkSetting(page, 'Purple Sky');

    await page.locator(`.color-swatch[data-color="${oldHex}"]`).dblclick();
    await expect(page.locator('#paint-bucket-dialog')).toBeVisible();

    // Nudge the recipe, then Cancel: the palette entry is untouched and
    // the mixer falls back to its default black-only mix.
    await setInkSlider(page, '#ff48b0', 10);
    await page.click('#btn-bucket-cancel');
    await expect(page.locator('#paint-bucket-dialog')).toBeHidden();
    expect(await savedInkSetting(page, 'Purple Sky')).toEqual(before);
    await expect(page.locator(`.color-swatch[data-color="${oldHex}"][data-mixed="1"]`)).toHaveCount(1);
    const bucketInks = await page.evaluate(() => window.State.bucketInks);
    expect(bucketInks).toEqual({ '#010101': 100 });
  });

  test('editing still requires a name', async ({ page }) => {
    await createProject(page, 'Edit Mixed Ink Name');

    await page.click('.color-swatch-add');
    await setInkSlider(page, '#010101', 0);
    await setInkSlider(page, '#0078bf', 100);
    await setInkSlider(page, '#ff48b0', 100);
    await page.locator('#bucket-ink-name').fill('Purple Sky');
    await page.click('#btn-bucket-save-mix');
    const oldHex = (await savedInkSetting(page, 'Purple Sky'))?.hex;

    await page.locator(`.color-swatch[data-color="${oldHex}"]`).dblclick();
    await expect(page.locator('#paint-bucket-dialog')).toBeVisible();
    await page.locator('#bucket-ink-name').fill('');
    await page.click('#btn-bucket-save-mix');

    // Blocked inline: dialog stays open, crimson highlight, nothing saved.
    await expect(page.locator('#paint-bucket-dialog')).toBeVisible();
    await expect(page.locator('#bucket-ink-name')).toHaveCSS('border-color', 'rgb(220, 20, 60)');
    expect((await savedInkSetting(page, 'Purple Sky'))?.hex).toBe(oldHex);
  });

  test('double-clicking a factory color still opens the Edit Colors manager', async ({ page }) => {
    await createProject(page, 'Edit Mixed Ink Factory');

    await page.locator('.color-swatch[data-color="#f65058"]').dblclick();
    await expect(page.locator('#color-manager-dialog')).toBeVisible();
    await expect(page.locator('#paint-bucket-dialog')).toBeHidden();
  });
});
