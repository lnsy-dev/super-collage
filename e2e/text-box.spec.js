import { test, expect } from '@playwright/test';
import { clearIndexedDB, createProject, selectTool } from './helpers.js';

test.beforeEach(async ({ page }) => {
  await clearIndexedDB(page);
});

async function overlayBox(page) {
  const box = await page.locator('#interaction-overlay').boundingBox();
  if (!box) throw new Error('interaction overlay not found');
  return box;
}

async function textLayer(page) {
  return page.evaluate(() => {
    const l = State.layers.find(x => x.isText);
    if (!l) return null;
    return {
      id: l.id,
      textMode: l.textMode,
      text: l.text,
      x: l.x, y: l.y, width: l.width, height: l.height,
      fontSize: l.textFontSize,
      letterSpacing: l.textLetterSpacing,
    };
  });
}

/** Move a text layer to a known spot and zoom in so handles are easy to hit. */
async function prepareLayerForResize(page) {
  await page.evaluate(async () => {
    const { Renderer } = await import('/src/app/renderer.js');
    const l = State.layers.find(x => x.isText);
    l.x = 120; l.y = 120;
    State.selectedId = l.id;
    State.selectedIds = [l.id];
    State.zoom = 1;
    Renderer.resize();
    Renderer.schedule();
    UI.refreshLayerList();
    UI.refreshProperties();
  });
  await page.waitForTimeout(250);
}

/** Drag a resize handle with synthetic pointer events (same approach as font-scale.spec.js). */
async function dragHandle(page, handleId, dx, dy) {
  const box = await overlayBox(page);
  const handles = await page.evaluate(async () => {
    const { Renderer } = await import('/src/app/renderer.js');
    const l = State.layers.find(x => x.isText);
    return Renderer.getHandles(l, State.zoom);
  });
  const h = handles.find(x => x.id === handleId);
  if (!h) throw new Error(`${handleId} handle not found`);
  const sx = box.x + h.x;
  const sy = box.y + h.y;
  await page.evaluate(({ sx, sy, dx, dy }) => {
    const el = document.getElementById('interaction-overlay');
    const orig = el.setPointerCapture;
    el.setPointerCapture = () => {};
    const opts = { pointerId: 42, isPrimary: true, bubbles: true, cancelable: true };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: sx, clientY: sy, buttons: 1 }));
    for (let k = 1; k <= 5; k++) {
      el.dispatchEvent(new PointerEvent('pointermove', {
        ...opts, clientX: sx + dx * k / 5, clientY: sy + dy * k / 5, buttons: 1,
      }));
    }
    el.dispatchEvent(new PointerEvent('pointerup', {
      ...opts, clientX: sx + dx, clientY: sy + dy, buttons: 0,
    }));
    el.setPointerCapture = orig;
  }, { sx, sy, dx, dy });
}

test.describe('Text tool — click vs click-drag', () => {
  test('a click opens the single-line editor', async ({ page }) => {
    await createProject(page, 'Text Click');
    await selectTool(page, 'text-line');

    const box = await overlayBox(page);
    await page.mouse.click(box.x + 180, box.y + 180);

    const editor = page.locator('.text-editor-input');
    await expect(editor).toBeVisible({ timeout: 15000 });

    const before = await textLayer(page);
    expect(before.textMode).toBe('line');

    await editor.fill('A single line');
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);

    const after = await textLayer(page);
    expect(after.textMode).toBe('line');
    expect(after.text).toBe('A single line');
  });

  test('a click-drag outlines a box and creates multi-line text', async ({ page }) => {
    await createProject(page, 'Text Box');
    await selectTool(page, 'text-line');

    const box = await overlayBox(page);
    const x0 = box.x + 150, y0 = box.y + 150;
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    await page.mouse.move(x0 + 320, y0 + 220, { steps: 8 });
    await page.mouse.up();

    const editor = page.locator('.text-editor-input');
    await expect(editor).toBeVisible({ timeout: 15000 });

    const before = await textLayer(page);
    expect(before.textMode).toBe('box');
    expect(before.width).toBeGreaterThan(0);
    expect(before.height).toBeGreaterThan(0);

    await editor.fill('First line\nSecond line\nThird line');
    // In a paragraph box Enter inserts a line break instead of committing,
    // so the editor must still be open after typing the newlines.
    await expect(editor).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);

    const after = await textLayer(page);
    expect(after.textMode).toBe('box');
    expect(after.text).toBe('First line\nSecond line\nThird line');
    // The dragged wrap width survives the commit …
    expect(after.width).toBe(before.width);
    // … and the box grows (never clips) to fit the three lines.
    expect(after.height).toBeGreaterThanOrEqual(before.height);
    expect(after.fontSize).toBe(before.fontSize);
  });

  test('resizing a multi-line box only reflows the line breaks', async ({ page }) => {
    await createProject(page, 'Text Box Resize');
    await selectTool(page, 'text-line');

    const box = await overlayBox(page);
    await page.mouse.move(box.x + 150, box.y + 150);
    await page.mouse.down();
    await page.mouse.move(box.x + 470, box.y + 330, { steps: 6 });
    await page.mouse.up();

    const editor = page.locator('.text-editor-input');
    await expect(editor).toBeVisible({ timeout: 15000 });
    await editor.fill('A long paragraph that should reflow when the text box is made wider.');
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);

    await prepareLayerForResize(page);
    const before = await textLayer(page);
    expect(before.textMode).toBe('box');

    await dragHandle(page, 'mr', 160, 0);
    await page.waitForTimeout(500);

    const after = await textLayer(page);
    expect(after.width).toBeGreaterThan(before.width);
    // Wrap-only: the glyph size is untouched by the resize.
    expect(after.fontSize).toBe(before.fontSize);
    expect(after.letterSpacing).toBe(before.letterSpacing);
  });

  test('resizing a single-line text scales the type', async ({ page }) => {
    await createProject(page, 'Text Line Resize');
    await page.click('[data-menu="file"]');
    await page.click('[data-action="add-text"]');
    const editor = page.locator('.text-editor-input');
    await expect(editor).toBeVisible({ timeout: 15000 });
    await editor.fill('Scale me');
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);

    await prepareLayerForResize(page);
    const before = await textLayer(page);
    expect(before.textMode).toBe('line');

    await dragHandle(page, 'br', 180, 120);
    await page.waitForTimeout(800);

    const after = await textLayer(page);
    expect(after.fontSize).toBeGreaterThan(before.fontSize);
    expect(after.width).toBeGreaterThan(before.width);
  });
});
