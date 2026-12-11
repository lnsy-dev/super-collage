// @ts-check
/* ═══════════════════════════════════════════════════════════════════
   Difference masks: creation semantics and deletion

   Regression coverage for the reports:

     "In a diff mask, the original image should remain, I should be
      able to delete the mask of a diff mask." (bbaf2e31)

     "A difference mask should have two layers, that are linked. Our
      mask layer that masks the target layer and the color layer, that
      contains the color for the mask. When we drag either layer, both
      layers should move." (242070fa)

   The model under test:

     - create-difference-mask keeps the original image layer AS ITS OWN
       LAYER and creates the mask layer on top of it;
     - the mask layer gets a linked COLOR COPY ('(diff)') that shows
       the mask's color in-session — mask layers are never rendered;
     - the chain base↔mask↔colorCopy means all three transform as one
       unit until Unlink;
     - deleting the mask layer (or its color copy) removes the whole
       mask + color overlay: no ghost layer survives, and the original
       image stays visible in-session (no reload needed) AND survives
       a reload.
   ═══════════════════════════════════════════════════════════════════ */
import { test, expect } from '@playwright/test';
import {
  clearIndexedDB, createProject, addImageFromBuffer, createSolidPngBuffer,
  reopenProject,
} from './helpers.js';

test.beforeEach(async ({ page }) => {
  await clearIndexedDB(page);
});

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

/** State summary of the page's layers, straight from State + IndexedDB. */
function diffMaskState(page) {
  return page.evaluate(async () => {
    const { DB } = await import('/src/app/db.js');
    const mask = window.State.layers.find(l => l.isMaskFor);
    const base = window.State.layers.find(l => (l.imageMaskIds || []).includes(mask?.id));
    const colorCopy = window.State.layers.find(l => l.name.includes('(diff)'));
    const blobs = await DB.getAll('imageBlobs');
    return {
      layerCount: window.State.layers.length,
      layerIds: window.State.layers.map(l => l.id),
      baseId: base?.id || null,
      maskId: mask?.id || null,
      colorCopyId: colorCopy?.id || null,
      baseLinkedToMask: !!base && !!mask &&
        (base.linkedIds || []).includes(mask.id) && (mask.linkedIds || []).includes(base.id),
      maskLinkedToColor: !!mask && !!colorCopy &&
        (mask.linkedIds || []).includes(colorCopy.id) && (colorCopy.linkedIds || []).includes(mask.id),
      diffCopies: window.State.layers.filter(l => l.name.includes('(diff)')).length,
      blobIds: blobs.map(b => b.layerId),
    };
  });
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

/** Create a project with two differently-colored images and a difference mask. */
async function setupDiffMask(page, projectName, maskColor = '#00cc00') {
  await createProject(page, projectName);
  await addImageFromBuffer(page, createSolidPngBuffer('#cc0000', 100, 100), { name: 'base.png' });
  // A separate image in a different ink becomes the mask layer, so the
  // masked area (which shows the mask's color copy) is distinguishable
  // from the revealed base on screen.
  await addImageFromBuffer(page, createSolidPngBuffer(maskColor, 100, 100), { name: 'cover.png' });
  await expect(page.locator('#layer-list .layer-row')).toHaveCount(2);
  const [baseId, coverId] = await page.evaluate(() => window.State.layers.map(l => l.id));
  await setLayerInk(page, baseId, '#cc0000');
  await setLayerInk(page, coverId, maskColor);

  await page.locator('.layer-row').nth(0).click();
  await page.locator('.layer-row').nth(1).click({ modifiers: ['Shift'] });
  await expect(page.locator('#btn-create-difference-mask')).toBeVisible();
  await page.click('#btn-create-difference-mask');

  await page.waitForFunction(() => {
    const base = window.State.layers.find(l => (l.imageMaskIds || []).length);
    return !!base && window.State.layers.length === 3 && !window.State.renderPending;
  }, null, { timeout: 15000 });
  // The creation's IndexedDB writes (color-copy record + blobs) trail the
  // state change — wait until every layer has a committed image blob.
  await page.waitForFunction(async () => {
    const { DB } = await import('/src/app/db.js');
    const blobs = await DB.getAll('imageBlobs');
    return window.State.layers.every(l => blobs.some(b => b.layerId === l.id));
  }, null, { timeout: 15000 });
  // …and wait for the action's own tail (it selects the mask layer) so
  // later selection changes from the test cannot be overwritten.
  await page.waitForFunction(() => {
    const mask = window.State.layers.find(l => l.isMaskFor);
    return !!mask && window.State.selectedIds.length === 1 &&
      window.State.selectedIds[0] === mask.id &&
      window.State.layers.every(l => !l._dirty);
  }, null, { timeout: 15000 });

  return diffMaskState(page);
}

/* ═══════════════════════════════════════════════════════════════════
   (B) Difference-mask creation semantics
   ═══════════════════════════════════════════════════════════════════ */

test.describe('Difference mask creation', () => {
  test('original stays its own layer; mask + linked color copy are created', async ({ page }) => {
    const state = await setupDiffMask(page, 'Diff Mask Semantics');

    // Exactly three layers: base, mask, color copy. The original image's
    // record and blob survive untouched.
    expect(state.layerCount).toBe(3);
    expect(state.baseId).toBeTruthy();
    expect(state.maskId).toBeTruthy();
    expect(state.colorCopyId).toBeTruthy();
    expect(state.diffCopies).toBe(1);
    expect(state.blobIds.sort()).toEqual([state.baseId, state.maskId, state.colorCopyId].sort());

    // The chain is linked: base↔mask and mask↔colorCopy.
    expect(state.baseLinkedToMask).toBe(true);
    expect(state.maskLinkedToColor).toBe(true);

    const baseRecord = await page.evaluate(async (id) => {
      const { DB } = await import('/src/app/db.js');
      return await DB.get('layers', id);
    }, state.baseId);
    expect(baseRecord.imageMaskIds).toEqual([state.maskId]);
    expect(baseRecord.linkedIds).toEqual([state.maskId]);
    expect(baseRecord.isMaskFor).toBe(null);

    const colorRecord = await page.evaluate(async (id) => {
      const { DB } = await import('/src/app/db.js');
      return await DB.get('layers', id);
    }, state.colorCopyId);
    // The color copy is a plain visible layer linked to the mask.
    expect(colorRecord.isMaskFor).toBe(null);
    expect(colorRecord.imageMaskIds).toEqual([]);
    expect(colorRecord.linkedIds).toEqual([state.maskId]);
  });

  test('the color copy shows the mask color over the base, and the pair persists across a reload', async ({ page }) => {
    const state = await setupDiffMask(page, 'Diff Mask Reload', '#00cc00');

    // The mask is fully opaque ink, so the base is cut everywhere and
    // the color copy renders on top: the screen shows the MASK's color.
    await expect.poll(async () => {
      const pixel = await screenPixelAt(page, state.maskId, 0.5, 0.5);
      return pixel ? pixel.g : -1;
    }, { timeout: 10000 }).toBeGreaterThan(150);
    await expect.poll(async () => {
      const pixel = await screenPixelAt(page, state.maskId, 0.5, 0.5);
      return pixel ? pixel.r : -1;
    }, { timeout: 10000 }).toBeLessThan(100);

    await reopenProject(page, 'Diff Mask Reload');
    // Let the project's async load finish before reading state.
    await page.waitForFunction(() => window.State.layers.length === 3 &&
      window.State.layers.every(l => !l._dirty) && !window.State.renderPending
    , null, { timeout: 20000 });
    const reloaded = await diffMaskState(page);

    expect(reloaded.layerCount).toBe(3);
    expect(reloaded.baseLinkedToMask).toBe(true);
    expect(reloaded.maskLinkedToColor).toBe(true);
    expect(reloaded.diffCopies).toBe(1);
    expect(reloaded.blobIds.sort()).toEqual([state.baseId, state.maskId, state.colorCopyId].sort());

    // The reloaded layers have live image canvases.
    const canvases = await page.evaluate(([baseId, maskId, colorId]) => {
      const byId = id => window.State.layers.find(l => l.id === id);
      const base = byId(baseId), mask = byId(maskId), color = byId(colorId);
      return {
        baseImage: !!base?._originalCanvas, maskImage: !!mask?._originalCanvas,
        colorImage: !!color?._originalCanvas,
        stillMasked: (base.imageMaskIds || []).includes(maskId) && mask.isMaskFor === baseId,
      };
    }, [reloaded.baseId, reloaded.maskId, reloaded.colorCopyId]);
    expect(canvases.baseImage).toBe(true);
    expect(canvases.maskImage).toBe(true);
    expect(canvases.colorImage).toBe(true);
    expect(canvases.stillMasked).toBe(true);
  });

  test('creating a difference mask twice does not duplicate the pair', async ({ page }) => {
    const state = await setupDiffMask(page, 'Diff Mask No Double');

    // Select base + color copy: areDifferenceMaskPair must block a second creation.
    await page.evaluate(([baseId, colorId]) => {
      window.State.selectedIds = [baseId, colorId];
      window.State.selectedId = baseId;
      window.UI.refreshLayerList();
    }, [state.baseId, state.colorCopyId]);
    await expect(page.locator('#btn-create-difference-mask')).toBeHidden();

    // Select mask + color copy: also blocked.
    await page.evaluate(([maskId, colorId]) => {
      window.State.selectedIds = [maskId, colorId];
      window.State.selectedId = maskId;
      window.UI.refreshLayerList();
    }, [state.maskId, state.colorCopyId]);
    await expect(page.locator('#btn-create-difference-mask')).toBeHidden();

    await expect(page.locator('#layer-list .layer-row')).toHaveCount(3);
  });
});

/* ═══════════════════════════════════════════════════════════════════
   (A) Deleting a difference mask
   ═══════════════════════════════════════════════════════════════════ */

test.describe('Difference mask deletion', () => {
  test('deleting the mask removes the color copy too; original visible immediately and after a reload', async ({ page }) => {
    const state = await setupDiffMask(page, 'Diff Mask Delete', '#00cc00');

    // While the difference mask exists the base is cut and the color
    // copy shows the mask's color.
    await expect.poll(async () => {
      const pixel = await screenPixelAt(page, state.maskId, 0.5, 0.5);
      return pixel ? pixel.g : -1;
    }, { timeout: 10000 }).toBeGreaterThan(150);

    // Delete the mask layer through the real pipeline.
    await page.evaluate((maskId) => {
      window.State.selectedId = maskId;
      window.State.selectedIds = [maskId];
      window.UI.refreshLayerList();
    }, state.maskId);
    await page.locator('#layer-buttons [data-action="delete-layer"]').click();
    // The color copy cascades away with the mask: only the base remains.
    await expect(page.locator('#layer-list .layer-row')).toHaveCount(1);

    // Immediate: the original image is visible again in-session.
    await expect.poll(async () => {
      const pixel = await screenPixelAt(page, state.baseId, 0.5, 0.5);
      return pixel ? pixel.r : -1;
    }, { timeout: 10000 }).toBeGreaterThan(150);
    await expect.poll(async () => {
      const pixel = await screenPixelAt(page, state.baseId, 0.5, 0.5);
      return pixel ? pixel.g : -1;
    }, { timeout: 10000 }).toBeLessThan(100);

    // No stale mask relationship survived in the base's record.
    const afterDelete = await page.evaluate(async (baseId) => {
      const { DB } = await import('/src/app/db.js');
      const rec = await DB.get('layers', baseId);
      return { imageMaskIds: rec.imageMaskIds, linkedIds: rec.linkedIds };
    }, state.baseId);
    expect(afterDelete.imageMaskIds).toEqual([]);
    expect(afterDelete.linkedIds).toEqual([]);

    // Reload: the original image is still there — not missing, and no
    // ghost color copy survived.
    await reopenProject(page, 'Diff Mask Delete');
    const reloaded = await diffMaskState(page);
    expect(reloaded.layerCount).toBe(1);
    expect(reloaded.layerIds).toEqual([state.baseId]);
    expect(reloaded.blobIds).toContain(state.baseId);

    const hasImage = await page.evaluate((baseId) => {
      const base = window.State.layers.find(l => l.id === baseId);
      return !!base?._originalCanvas;
    }, state.baseId);
    expect(hasImage).toBe(true);

    // And it still renders.
    await expect.poll(async () => {
      const pixel = await screenPixelAt(page, state.baseId, 0.5, 0.5);
      return pixel ? pixel.r : -1;
    }, { timeout: 10000 }).toBeGreaterThan(150);
  });

  test('deleting the color copy removes the mask too — no invisible cut survives', async ({ page }) => {
    const state = await setupDiffMask(page, 'Diff Mask Delete Color', '#00cc00');

    // Delete the COLOR copy through the real pipeline.
    await page.evaluate((colorId) => {
      window.State.selectedId = colorId;
      window.State.selectedIds = [colorId];
      window.UI.refreshLayerList();
    }, state.colorCopyId);
    await page.locator('#layer-buttons [data-action="delete-layer"]').click();
    // The mask cascades away with its color copy: only the base remains.
    await expect(page.locator('#layer-list .layer-row')).toHaveCount(1);

    // The original image is visible again — not silently cut by an
    // orphaned mask.
    await expect.poll(async () => {
      const pixel = await screenPixelAt(page, state.baseId, 0.5, 0.5);
      return pixel ? pixel.r : -1;
    }, { timeout: 10000 }).toBeGreaterThan(150);

    const afterDelete = await page.evaluate(async (baseId) => {
      const { DB } = await import('/src/app/db.js');
      const rec = await DB.get('layers', baseId);
      return { imageMaskIds: rec.imageMaskIds, linkedIds: rec.linkedIds };
    }, state.baseId);
    expect(afterDelete.imageMaskIds).toEqual([]);
    expect(afterDelete.linkedIds).toEqual([]);

    // Reload: only the original image remains.
    await reopenProject(page, 'Diff Mask Delete Color');
    const reloaded = await diffMaskState(page);
    expect(reloaded.layerCount).toBe(1);
    expect(reloaded.layerIds).toEqual([state.baseId]);
  });

  test('deleting the mask layer clears both link lists with no self-references', async ({ page }) => {
    const state = await setupDiffMask(page, 'Diff Mask Delete Links');

    await page.evaluate((maskId) => {
      window.State.selectedId = maskId;
      window.State.selectedIds = [maskId];
      window.UI.refreshLayerList();
    }, state.maskId);
    await page.locator('#layer-buttons [data-action="delete-layer"]').click();
    await expect(page.locator('#layer-list .layer-row')).toHaveCount(1);

    const records = await page.evaluate(async () => {
      const { DB } = await import('/src/app/db.js');
      return (await DB.getAll('layers')).map(r => ({
        id: r.id, name: r.name, linkedIds: r.linkedIds,
        imageMaskIds: r.imageMaskIds, isMaskFor: r.isMaskFor,
      }));
    });
    expect(records).toHaveLength(1);
    const base = records[0];
    expect(base.id).toBe(state.baseId);
    expect(base.linkedIds).toEqual([]);
    expect(base.imageMaskIds).toEqual([]);
    expect(base.isMaskFor).toBe(null);
  });
});
