import { test, expect } from '@playwright/test';
import fs from 'fs/promises';
import sharp from 'sharp';
import {
  clearIndexedDB, createProject, getProjectPageIds, loadPageById,
  addImageFromBuffer, createSolidPngBuffer, setLayerColorDirect,
} from './helpers.js';

test.beforeEach(async ({ page }) => {
  await clearIndexedDB(page);
});

// An SVG layer stores its source as an <img> in `_svgImage` — never an
// `_originalCanvas` or `_processedCanvas` bitmap. A layer hydrated fresh from
// DB records (as the multi-page exporters do) therefore has NO bitmap caches
// at all, and a guard that demands one silently drops every SVG layer from
// the plate — in multi-page exports, where every layer is hydrated.
const SVG_ART = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800">' +
  '<rect width="600" height="800" fill="black"/>' +
  '<circle cx="300" cy="300" r="200" fill="white"/></svg>';

/** Darkest pixel of a downloaded plate PNG (255 = blank white plate). */
async function plateMinGrey(download) {
  const buf = await fs.readFile(await download.path());
  const { data } = await sharp(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  let min = 255;
  for (const v of data) if (v < min) min = v;
  return min;
}

test.describe('SVG layers in plate export', () => {
  test('booklet export prints hydrated SVG layers — an SVG-only ink gets its file', async ({ page }) => {
    await createProject(page, 'SVG Plate Booklet', { pageSize: 'half-letter', pageCount: 4 });
    const pageIds = await getProjectPageIds(page);

    // Page 1: an SVG layer printing in an ink nothing else prints in.
    await loadPageById(page, pageIds[0]);
    await addImageFromBuffer(page, Buffer.from(SVG_ART, 'utf8'), { name: 'vec.svg', mimeType: 'image/svg+xml' });
    await setLayerColorDirect(page, '#0078bf');
    await page.evaluate(() => window.PageManager.saveActivePage());

    // Page 2: a plain image in a different ink, so the two inks are separable.
    await loadPageById(page, pageIds[1]);
    await addImageFromBuffer(page, createSolidPngBuffer('#000000', 900, 900), { name: 'yellow.png' });
    await setLayerColorDirect(page, '#ffe800');
    await page.evaluate(() => window.PageManager.saveActivePage());

    await page.click('.menu-item[data-menu="file"]');
    await page.click('[data-action="export"]');
    await expect(page.locator('#export-dialog')).toBeVisible();
    await page.selectOption('#export-target-size', 'letter');
    await page.locator('input[name="export-booklet-layout"][value="folio"]').click();

    const downloads = [];
    page.on('download', d => downloads.push(d));
    await page.click('#btn-export-go');
    await expect(page.locator('#export-progress .export-progress-label'))
      .toContainText('Done!', { timeout: 150000 });

    // Before the fix the SVG ink's plate rendered blank on every page, so the
    // exporter skipped it entirely and no file for it was ever saved. 4 folio
    // pages → one sheet: the SVG ink prints only on side 1 (page 1's half),
    // yellow only on side 2 (page 2's half).
    const names = downloads.map(d => d.suggestedFilename());
    expect(names).toContain('svg-plate-booklet-blue-sheet-1.png');
    expect(names).not.toContain('svg-plate-booklet-blue-sheet-2.png');
    expect(names).toContain('svg-plate-booklet-yellow-sheet-2.png');
    expect(names).not.toContain('svg-plate-booklet-yellow-sheet-1.png');

    // And the SVG ink's plate actually carries the artwork — not blank white.
    const svgDownload = downloads.find(d => d.suggestedFilename() === 'svg-plate-booklet-blue-sheet-1.png');
    expect(await plateMinGrey(svgDownload)).toBeLessThan(128);
  });

  test('exportLayers renders every plate of a freshly hydrated SVG layer, including mixed-ink components', async ({ page }) => {
    await createProject(page, 'SVG Plate Hydrated');
    await addImageFromBuffer(page, Buffer.from(SVG_ART, 'utf8'), { name: 'vec.svg', mimeType: 'image/svg+xml' });
    // An off-palette red that is exactly reproducible as an ink mix: the
    // export decomposes it into its component drums (the mixed-ink export
    // path, a different contribution list with the same guard).
    await setLayerColorDirect(page, '#882C31');
    await page.evaluate(() => window.PageManager.saveActivePage());

    // Reproduce the export path exactly: hydrate fresh layer objects from the
    // DB records (no display caches), then render every plate.
    const pageId = (await getProjectPageIds(page))[0];
    const result = await page.evaluate(async (pid) => {
      const { ExportEngine } = await import('/src/app/export-engine.js');
      const { PageManager } = await import('/src/app/page-manager.js');
      const { CANVAS_W, CANVAS_H } = await import('/src/app/constants.js');
      const layers = await PageManager.loadPageLayers(pid);
      const hydratedSvg = layers.some(l => l.isSvg && l._svgImage && !l._originalCanvas);
      const plates = await ExportEngine.exportLayers(layers, CANVAS_W, CANVAS_H);
      const out = {};
      for (const [color, canvas] of plates.entries()) {
        const s = new OffscreenCanvas(64, 64);
        const sctx = s.getContext('2d', { willReadFrequently: true });
        sctx.drawImage(canvas, 0, 0, 64, 64);
        const d = sctx.getImageData(0, 0, 64, 64).data;
        let min = 255;
        for (let i = 0; i < d.length; i += 4) if (d[i] < min) min = d[i];
        out[color] = min;
      }
      return { hydratedSvg, minGrey: out };
    }, pageId);

    expect(result.hydratedSvg).toBe(true);
    // The layer's exact ink mix: black + red + neon pink reproduce #882C31.
    // Before the fix every one of these plates rendered blank (the sole layer
    // feeding them was dropped), so no ink file existed at all.
    expect(Object.keys(result.minGrey).sort()).toEqual(['#010101', '#f65058', '#ff48b0']);
    // Every component plate carries ink — a low-coverage component (light
    // pink) prints as a light grey, so assert non-blank rather than dark.
    for (const min of Object.values(result.minGrey)) {
      expect(min).toBeLessThan(255);
    }
  });
});
