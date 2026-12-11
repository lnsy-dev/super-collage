// @ts-check
/* ═══════════════════════════════════════════════════════════════════
   Difference masks: the mask + color-copy pair transforms and paints
   as one unit over the masked layer

   Coverage for the report (242070fa):

     "A difference mask should have two layers, that are linked (using
      our link code). Our mask layer that masks the target layer and
      the color layer, that contains the color for the mask. When we
      drag either layer, both layers should move, making sure the mask
      and the color are in the same place / scale over the masked
      layer. … uses our linked layer code, that should allow us to
      move, rotate, scale and reflect layers and have linked layers get
      processed the same way."

   Model under test (three layers in state, two of them the difference
   mask itself):

     base    — the masked target layer;
     mask    — masks the base, linked to the base;
     '(diff)'— the color copy: a visible twin of the mask linked to the
               mask, showing the mask's color in-session.

   The whole chain base↔mask↔colorCopy must move (drag + arrow nudge),
   rotate (handle + numeric), scale (numeric resize) and reflect (flip
   actions) as one unit, so the mask and its color stay in the same
   place and scale over the masked layer. Brushing the mask must keep
   the color copy's visible area in sync with the mask's cut.
   ═══════════════════════════════════════════════════════════════════ */
import { test, expect } from '@playwright/test';
import {
  clearIndexedDB, createProject, addImageFromBuffer, createSolidPngBuffer,
} from './helpers.js';

test.beforeEach(async ({ page }) => {
  await clearIndexedDB(page);
});

/** The difference-mask trio: base, mask, color copy, with relationships. */
function trio(page) {
  return page.evaluate(() => {
    const base = window.State.layers.find(l => (l.imageMaskIds || []).length);
    if (!base) throw new Error('no difference mask pair found');
    const mask = window.State.layers.find(l => l.id === base.imageMaskIds[0]);
    const color = window.State.layers.find(l => l.name.includes('(diff)'));
    if (!mask || !color) throw new Error('difference mask pair incomplete');
    return {
      baseId: base.id, maskId: mask.id, colorId: color.id,
      colorLinkedToMask: (color.linkedIds || []).includes(mask.id) &&
        (mask.linkedIds || []).includes(color.id),
      baseLinkedToMask: (base.linkedIds || []).includes(mask.id) &&
        (mask.linkedIds || []).includes(base.id),
    };
  });
}

/** Geometry of a layer in document space. */
function geomOf(page, id) {
  return page.evaluate(lid => {
    const l = window.State.layers.find(x => x.id === lid);
    return {
      x: l.x, y: l.y, width: l.width, height: l.height,
      rotation: l.rotation, flipH: l.flipH, flipV: l.flipV,
      center: { x: l.x + l.width / 2, y: l.y + l.height / 2 },
    };
  }, id);
}

async function trioGeom(page, ids) {
  return {
    base: await geomOf(page, ids.baseId),
    mask: await geomOf(page, ids.maskId),
    color: await geomOf(page, ids.colorId),
  };
}

/**
 * Recolor a layer through the app's ink color and wait for the async
 * reprocess to actually produce that color (imported images are
 * colorized to `layer.color` — imported PNGs render in the layer's ink,
 * not their file's pixels).
 */
async function setLayerInk(page, layerId, hex) {
  await page.evaluate(([lid, color]) => {
    const l = window.State.layers.find(x => x.id === lid);
    l.color = color;
    l._dirty = true;
    window.DB.saveLayer(l);
    window.Renderer.schedule();
  }, [layerId, hex]);
  await page.waitForFunction(([lid, color]) => {
    const l = window.State.layers.find(x => x.id === lid);
    if (!l || l._dirty || !l._processedCanvas) return false;
    const ctx = l._processedCanvas.getContext('2d');
    const d = ctx.getImageData(
      Math.floor(l._processedCanvas.width / 2), Math.floor(l._processedCanvas.height / 2), 1, 1,
    ).data;
    const m = color.match(/^#(..)(..)(..)$/);
    return d[0] === parseInt(m[1], 16) && d[1] === parseInt(m[2], 16) &&
      d[2] === parseInt(m[3], 16) && d[3] === 255;
  }, [layerId, hex], { timeout: 15000 });
}

/** Create a project with a red base and a green cover, and a difference mask. */
async function setupTrio(page, projectName) {
  await createProject(page, projectName);
  await addImageFromBuffer(page, createSolidPngBuffer('#cc0000', 100, 100), { name: 'base.png' });
  await addImageFromBuffer(page, createSolidPngBuffer('#00cc00', 100, 100), { name: 'cover.png' });
  await expect(page.locator('#layer-list .layer-row')).toHaveCount(2);
  const [baseId, coverId] = await page.evaluate(() => window.State.layers.map(l => l.id));
  await setLayerInk(page, baseId, '#cc0000');
  await setLayerInk(page, coverId, '#00cc00');

  await page.locator('.layer-row').nth(0).click();
  await page.locator('.layer-row').nth(1).click({ modifiers: ['Shift'] });
  await expect(page.locator('#btn-create-difference-mask')).toBeVisible();
  await page.click('#btn-create-difference-mask');

  await page.waitForFunction(() => {
    const base = window.State.layers.find(l => (l.imageMaskIds || []).length);
    return !!base && window.State.layers.length === 3 && !window.State.renderPending;
  }, null, { timeout: 15000 });
  // The create action's tail (saves, selection, refreshes) outlives the
  // state change above — wait until it has finished: the mask layer is
  // selected and every layer is committed.
  await page.waitForFunction(() => {
    const mask = window.State.layers.find(l => l.isMaskFor);
    return !!mask && window.State.selectedIds.length === 1 &&
      window.State.selectedIds[0] === mask.id &&
      window.State.layers.every(l => !l._dirty);
  }, null, { timeout: 15000 });
  return trio(page);
}

/** Set zoom like the zoom-in/zoom-out actions do, then let the renderer settle. */
async function setZoom(page, zoom) {
  await page.evaluate(z => {
    window.State.zoom = z;
    window.Renderer.resize();
    window.Renderer.schedule();
  }, zoom);
  await page.waitForFunction(() => !window.State.renderPending && !window.State.zoomDebounceTimer,
    null, { timeout: 15000 });
  await page.waitForTimeout(200);
}

/**
 * Client-space point for a fraction (fx, fy ∈ [0,1]) of a layer's
 * bounds — dispatched as real clientX/clientY so the app's own
 * getCanvasXY handlers see the same coordinates a real pointer would.
 * The overlay is padded by CANVAS_PAD (page px, scaled by zoom) — the
 * live ov.style.left can lag a fresh resize, so read CANVAS_PAD directly.
 */
async function layerClientPoint(page, layerId, fx, fy) {
  return page.evaluate(async ([lid, fxx, fyy]) => {
    const { CANVAS_PAD } = await import('/src/app/constants.js');
    const l = window.State.layers.find(x => x.id === lid);
    const ov = document.getElementById('interaction-overlay');
    const rect = ov.getBoundingClientRect();
    const b = window.Renderer._getLayerScreenBounds(l, window.State.zoom);
    const padPx = CANVAS_PAD * window.State.zoom;
    const ox = b.left + padPx + b.width * fxx;
    const oy = b.top + padPx + b.height * fyy;
    return { clientX: Math.round(rect.left + ox), clientY: Math.round(rect.top + oy) };
  }, [layerId, fx, fy]);
}

/** Pointer-drag a layer's body by (dx, dy) screen px through the real handlers. */
async function dragBody(page, layerId, dx, dy) {
  const start = await layerClientPoint(page, layerId, 0.5, 0.5);
  await page.evaluate(({ sx, sy, ex, ey }) => {
    const el = document.getElementById('interaction-overlay');
    const orig = el.setPointerCapture;
    el.setPointerCapture = () => {};
    const opts = { pointerId: 42, isPrimary: true, bubbles: true, cancelable: true };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: sx, clientY: sy, buttons: 1 }));
    el.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: ex, clientY: ey, buttons: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX: ex, clientY: ey, buttons: 0 }));
    el.setPointerCapture = orig;
  }, { sx: start.clientX, sy: start.clientY, ex: start.clientX + dx, ey: start.clientY + dy });
  await page.waitForTimeout(150);
}

/** Pointer-drag a named handle of a layer through the real handlers. */
async function dragHandle(page, layerId, handleId, dx, dy) {
  const box = await page.locator('#interaction-overlay').boundingBox();
  if (!box) throw new Error('Canvas not found');
  const h = await page.evaluate(([lid, hid]) => {
    const l = window.State.layers.find(l => l.id === lid);
    return window.Renderer.getHandles(l, window.State.zoom).find(x => x.id === hid);
  }, [layerId, handleId]);
  if (!h) throw new Error(handleId + ' handle not found');
  const sx = box.x + h.x, sy = box.y + h.y;
  await page.evaluate(({ sx, sy, ex, ey }) => {
    const el = document.getElementById('interaction-overlay');
    const orig = el.setPointerCapture;
    el.setPointerCapture = () => {};
    const opts = { pointerId: 42, isPrimary: true, bubbles: true, cancelable: true };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: sx, clientY: sy, buttons: 1 }));
    el.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: ex, clientY: ey, buttons: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX: ex, clientY: ey, buttons: 0 }));
    el.setPointerCapture = orig;
  }, { sx, sy, ex: sx + dx, ey: sy + dy });
  await page.waitForTimeout(150);
}

/** Fill a properties input (id `#prop-<prop>`) and press Enter. */
async function setProp(page, prop, value) {
  const input = page.locator(`#prop-${prop}`);
  await input.fill(String(value));
  await expect(input).toHaveValue(String(value));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(120);
}

async function selectLayer(page, id) {
  await page.evaluate(lid => {
    window.State.selectedId = lid;
    window.State.selectedIds = [lid];
    window.UI.refreshLayerList();
    window.UI.refreshProperties();
  }, id);
  await page.waitForFunction(lid => window.State.selectedId === lid, id, { timeout: 5000 });
}

/** On-screen pixel color at (fx, fy ∈ [0,1]) of the named layer. */
function screenPixelAt(page, layerId, fx, fy) {
  return page.evaluate(([layerId, fxx, fyy]) => {
    const l = window.State.layers.find(x => x.id === layerId);
    if (!l) return null;
    const canvas = document.getElementById('display-canvas');
    const cx = Math.round((l.x + l.width * fxx) * window.State.zoom);
    const cy = Math.round((l.y + l.height * fyy) * window.State.zoom);
    const bx = Math.min(canvas.width - 1, Math.round(cx * window.Renderer._displayScale));
    const by = Math.min(canvas.height - 1, Math.round(cy * window.Renderer._displayScale));
    const d = canvas.getContext('2d').getImageData(bx, by, 1, 1).data;
    return { r: d[0], g: d[1], b: d[2], a: d[3] };
  }, [layerId, fx, fy]);
}

/* ═══════════════════════════════════════════════════════════════════
   Moving
   ═══════════════════════════════════════════════════════════════════ */

test.describe('Difference mask pair: moving', () => {
  test('dragging the pair moves base, mask and color copy by the same delta', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Drag Move');
    expect(ids.colorLinkedToMask).toBe(true);
    expect(ids.baseLinkedToMask).toBe(true);
    // Zoom in first: at the default fit zoom the 100px pair is ~12px on
    // screen and a press on its center can land on a resize handle.
    await setZoom(page, 4);

    const before = await trioGeom(page, ids);
    // Screen-space drag delta: page-space delta is scaled by 1/zoom.
    const z = await page.evaluate(() => window.State.zoom);
    // The color copy is the topmost layer of the pair — a press on the
    // pair hits it (that is what the user grabs).
    await dragBody(page, ids.colorId, 40, 25);
    const after = await trioGeom(page, ids);

    for (const key of ['base', 'mask', 'color']) {
      expect(after[key].x - before[key].x).toBeCloseTo(40 / z, 4);
      expect(after[key].y - before[key].y).toBeCloseTo(25 / z, 4);
      expect(after[key].width).toBeCloseTo(before[key].width, 5);
      expect(after[key].height).toBeCloseTo(before[key].height, 5);
    }
    // Offsets between the three are untouched: mask and color still sit
    // exactly over the masked layer.
    expect(after.mask.x - after.base.x).toBeCloseTo(before.mask.x - before.base.x, 5);
    expect(after.color.x - after.base.x).toBeCloseTo(before.color.x - before.base.x, 5);
    expect(after.color.y - after.base.y).toBeCloseTo(before.color.y - before.base.y, 5);
  });

  test('dragging either layer — base included — keeps the pair glued', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Drag Base');
    // Select the base row explicitly and drag it via its own center.
    await selectLayer(page, ids.baseId);
    // Zoom in so the drag lands on the layer body, not a handle.
    await setZoom(page, 4);
    const before = await trioGeom(page, ids);
    const z = await page.evaluate(() => window.State.zoom);
    await dragBody(page, ids.baseId, -30, -10);
    const after = await trioGeom(page, ids);

    for (const key of ['base', 'mask', 'color']) {
      expect(after[key].x - before[key].x).toBeCloseTo(-30 / z, 4);
      expect(after[key].y - before[key].y).toBeCloseTo(-10 / z, 4);
    }
  });

  test('arrow-key nudge carries the color copy with the pair', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Nudge');
    await selectLayer(page, ids.baseId);

    const before = await trioGeom(page, ids);
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(150);
    const afterDown = await trioGeom(page, ids);
    for (const key of ['base', 'mask', 'color']) {
      expect(afterDown[key].y - before[key].y).toBe(1);
      expect(afterDown[key].x).toBe(before[key].x);
    }

    await page.keyboard.press('Shift+ArrowRight');
    await page.waitForTimeout(150);
    const afterRight = await trioGeom(page, ids);
    for (const key of ['base', 'mask', 'color']) {
      expect(afterRight[key].x - afterDown[key].x).toBe(10);
      expect(afterRight[key].y).toBe(afterDown[key].y);
    }
  });
});

/* ═══════════════════════════════════════════════════════════════════
   Scaling
   ═══════════════════════════════════════════════════════════════════ */

test.describe('Difference mask pair: scaling', () => {
  test('numeric resize scales the trio in lockstep and stays over the base', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Scale');
    await selectLayer(page, ids.baseId);

    await setProp(page, 'w', 200);

    const g = await trioGeom(page, ids);
    expect(g.base.width).toBe(200);
    expect(g.mask.width).toBe(200);
    expect(g.color.width).toBe(200);
    expect(g.mask.height).toBeCloseTo(g.base.height, 5);
    expect(g.color.height).toBeCloseTo(g.base.height, 5);
    // Centers aligned: the mask and its color still cover the base.
    expect(g.mask.center.x).toBeCloseTo(g.base.center.x, 5);
    expect(g.mask.center.y).toBeCloseTo(g.base.center.y, 5);
    expect(g.color.center.x).toBeCloseTo(g.base.center.x, 5);
    expect(g.color.center.y).toBeCloseTo(g.base.center.y, 5);

    const rel = await page.evaluate(([baseId, maskId, colorId]) => {
      const byId = id => window.State.layers.find(l => l.id === id);
      const base = byId(baseId), mask = byId(maskId), color = byId(colorId);
      return {
        stillMasked: (base.imageMaskIds || []).includes(maskId) && mask.isMaskFor === baseId,
        baseLinked: (base.linkedIds || []).includes(maskId),
        colorLinked: (color.linkedIds || []).includes(maskId) && (mask.linkedIds || []).includes(colorId),
      };
    }, [ids.baseId, ids.maskId, ids.colorId]);
    expect(rel.stillMasked).toBe(true);
    expect(rel.baseLinked).toBe(true);
    expect(rel.colorLinked).toBe(true);
  });
});

/* ═══════════════════════════════════════════════════════════════════
   Rotating
   ═══════════════════════════════════════════════════════════════════ */

test.describe('Difference mask pair: rotating', () => {
  test('rotate handle applies the same delta to base, mask and color copy', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Rotate');
    await selectLayer(page, ids.maskId);

    const before = await trioGeom(page, ids);
    await dragHandle(page, ids.maskId, 'rotate', 60, 0);
    const after = await trioGeom(page, ids);

    expect(after.mask.rotation).toBeGreaterThan(5);
    expect(after.base.rotation).toBeCloseTo(after.mask.rotation, 5);
    expect(after.color.rotation).toBeCloseTo(after.mask.rotation, 5);
    // Rotation is about each layer's own center: positions are untouched
    // and the pair stays over the base.
    for (const key of ['base', 'mask', 'color']) {
      expect(after[key].center.x).toBeCloseTo(before[key].center.x, 5);
      expect(after[key].center.y).toBeCloseTo(before[key].center.y, 5);
      expect(after[key].width).toBeCloseTo(before[key].width, 5);
    }
  });

  test('numeric rotation rotates the trio together', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Rotate Numeric');
    await selectLayer(page, ids.baseId);

    await setProp(page, 'rot', 45);

    const g = await trioGeom(page, ids);
    expect(g.base.rotation).toBeCloseTo(45, 5);
    expect(g.mask.rotation).toBeCloseTo(45, 5);
    expect(g.color.rotation).toBeCloseTo(45, 5);
    expect(g.mask.center.x).toBeCloseTo(g.base.center.x, 5);
    expect(g.color.center.y).toBeCloseTo(g.base.center.y, 5);
  });
});

/* ═══════════════════════════════════════════════════════════════════
   Reflecting
   ═══════════════════════════════════════════════════════════════════ */

test.describe('Difference mask pair: reflecting', () => {
  test('flip horizontal reflects the trio together', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Flip H');
    await selectLayer(page, ids.baseId);

    const before = await trioGeom(page, ids);
    await page.evaluate(() => window.handleAction('flip-h'));
    await page.waitForTimeout(150);
    const after = await trioGeom(page, ids);

    for (const key of ['base', 'mask', 'color']) {
      expect(after[key].flipH).toBe(true);
      expect(after[key].flipV).toBe(before[key].flipV);
      // Centers unchanged: the pair stays exactly over the masked layer.
      expect(after[key].center.x).toBeCloseTo(before[key].center.x, 5);
      expect(after[key].center.y).toBeCloseTo(before[key].center.y, 5);
    }
  });

  test('flip vertical reflects the trio together', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Flip V');
    await selectLayer(page, ids.maskId);

    const before = await trioGeom(page, ids);
    await page.evaluate(() => window.handleAction('flip-v'));
    await page.waitForTimeout(150);
    const after = await trioGeom(page, ids);

    for (const key of ['base', 'mask', 'color']) {
      expect(after[key].flipV).toBe(true);
      expect(after[key].flipH).toBe(before[key].flipH);
      expect(after[key].center.x).toBeCloseTo(before[key].center.x, 5);
      expect(after[key].center.y).toBeCloseTo(before[key].center.y, 5);
    }
  });

  test('reflecting keeps the mask and its color aligned over the base on screen', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Flip Visual');
    // Reflect the whole trio, then verify the rendered pair still shows
    // the mask's color exactly where the mask cuts the base: the screen
    // center must be the color copy's green before AND after the flip.
    const greenAt = async () => {
      const pixel = await screenPixelAt(page, ids.colorId, 0.5, 0.5);
      return pixel ? pixel.g - pixel.r : -999;
    };
    await expect.poll(greenAt, { timeout: 10000 }).toBeGreaterThan(80);
    await selectLayer(page, ids.baseId);
    await page.evaluate(() => window.handleAction('flip-h'));
    await page.waitForTimeout(200);
    await expect.poll(greenAt, { timeout: 10000 }).toBeGreaterThan(80);
  });
});

/* ═══════════════════════════════════════════════════════════════════
   Painting
   ═══════════════════════════════════════════════════════════════════ */

test.describe('Difference mask pair: painting', () => {
  test('brushing the mask reveals the base and cuts the color copy in sync', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Paint Sync');

    // Before brushing, the fully opaque mask cuts the base everywhere and
    // the color copy shows the mask's green over it.
    await expect.poll(async () => {
      const pixel = await screenPixelAt(page, ids.maskId, 0.5, 0.5);
      return pixel ? pixel.g - pixel.r : -999;
    }, { timeout: 10000 }).toBeGreaterThan(80);

    // Brush the mask layer's center with the real pointer pipeline (the
    // mask tools paint on pointerdown — no resize handles involved, so
    // the default fit zoom is fine).
    await page.evaluate(() => window.UI.setTool('mask-draw'));
    await page.waitForFunction(() => window.State.tool === 'mask-draw', null, { timeout: 5000 });
    await selectLayer(page, ids.maskId);
    const pt = await layerClientPoint(page, ids.maskId, 0.5, 0.5);
    await page.evaluate(({ clientX, clientY }) => {
      const el = document.getElementById('interaction-overlay');
      const orig = el.setPointerCapture;
      el.setPointerCapture = () => {}; // synthetic pointerId: no active pointer to capture
      const opts = { pointerId: 42, isPrimary: true, bubbles: true, cancelable: true, buttons: 1 };
      el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX, clientY }));
      el.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX, clientY, buttons: 0 }));
      el.setPointerCapture = orig;
    }, pt);
    await page.waitForTimeout(300);

    // The mask canvas and the color copy's mask canvas both lost alpha at
    // the brushed point (painted together through the paint group)…
    const alphas = await page.evaluate(([maskId, colorId]) => {
      const byId = id => window.State.layers.find(l => l.id === id);
      const read = (l) => {
        const ctx = l._maskCanvas?.getContext('2d');
        if (!ctx) return null;
        return ctx.getImageData(Math.floor(l._maskCanvas.width / 2), Math.floor(l._maskCanvas.height / 2), 1, 1).data[3];
      };
      return { mask: read(byId(maskId)), color: read(byId(colorId)) };
    }, [ids.maskId, ids.colorId]);
    expect(alphas.mask).toBe(0);
    expect(alphas.color).toBe(0);

    // …and on screen the brushed point now shows the BASE's red (the
    // base is revealed where the mask is cut, and the color copy no
    // longer covers it there).
    await expect.poll(async () => {
      const pixel = await screenPixelAt(page, ids.baseId, 0.5, 0.5);
      return pixel ? pixel.r - pixel.g : -999;
    }, { timeout: 10000 }).toBeGreaterThan(80);
  });

  test('one undo restores the stroke on both mask and color copy', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Paint Undo');

    // Brush the mask center through the real pointer pipeline.
    await page.evaluate(() => window.UI.setTool('mask-draw'));
    await page.waitForFunction(() => window.State.tool === 'mask-draw', null, { timeout: 5000 });
    await selectLayer(page, ids.maskId);
    const pt = await layerClientPoint(page, ids.maskId, 0.5, 0.5);
    await page.evaluate(({ clientX, clientY }) => {
      const el = document.getElementById('interaction-overlay');
      const orig = el.setPointerCapture;
      el.setPointerCapture = () => {}; // synthetic pointerId: no active pointer to capture
      const opts = { pointerId: 42, isPrimary: true, bubbles: true, cancelable: true, buttons: 1 };
      el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX, clientY }));
      el.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX, clientY, buttons: 0 }));
      el.setPointerCapture = orig;
    }, pt);

    const centerAlpha = ([maskId, colorId]) => page.evaluate(([mid, cid]) => {
      const read = (l) => {
        const ctx = l._maskCanvas?.getContext('2d');
        if (!ctx) return null;
        return ctx.getImageData(Math.floor(l._maskCanvas.width / 2), Math.floor(l._maskCanvas.height / 2), 1, 1).data[3];
      };
      const byId = id => window.State.layers.find(x => x.id === id);
      return { mask: read(byId(mid)), color: read(byId(cid)) };
    }, [maskId, colorId]);

    // The stroke painted both group members…
    await expect.poll(async () => (await centerAlpha([ids.maskId, ids.colorId])).mask, { timeout: 10000 }).toBe(0);
    expect((await centerAlpha([ids.maskId, ids.colorId])).color).toBe(0);

    // …and ONE undo restores both — the stroke pushed a single group
    // snapshot, not one entry per painted layer.
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Control+z');
    const undone = await centerAlpha([ids.maskId, ids.colorId]);
    expect(undone.mask).toBe(255);
    expect(undone.color).toBe(255);
  });
});

/* ═══════════════════════════════════════════════════════════════════
   Deletion edge cases
   ═══════════════════════════════════════════════════════════════════ */

test.describe('Difference mask pair: deletion edges', () => {
  test('deleting the masked base keeps mask and color copy as plain layers', async ({ page }) => {
    const ids = await setupTrio(page, 'Diff Mask Delete Base');

    await page.evaluate((baseId) => {
      window.State.selectedId = baseId;
      window.State.selectedIds = [baseId];
      window.UI.refreshLayerList();
    }, ids.baseId);
    await page.locator('#layer-buttons [data-action="delete-layer"]').click();
    await expect(page.locator('#layer-list .layer-row')).toHaveCount(2);

    const state = await page.evaluate(() => ({
      layers: window.State.layers.map(l => ({
        id: l.id, name: l.name, isMaskFor: l.isMaskFor,
        imageMaskIds: l.imageMaskIds, linkedIds: l.linkedIds,
      })),
    }));
    expect(state.layers).toHaveLength(2);
    // Neither survivor is a mask for anything anymore…
    expect(state.layers.every(l => !l.isMaskFor && !(l.imageMaskIds || []).length)).toBe(true);
    // …but they stay linked to each other.
    const mask = state.layers.find(l => !l.name.includes('(diff)'));
    const color = state.layers.find(l => l.name.includes('(diff)'));
    expect((mask.linkedIds || [])).toContain(color.id);
    expect((color.linkedIds || [])).toContain(mask.id);
  });
});
