import { test, expect } from '@playwright/test';
import { clearIndexedDB, createProject } from './helpers.js';

test.beforeEach(async ({ page }) => {
  await clearIndexedDB(page);
});

// The selection outline lives on the interaction-overlay canvas, drawn in
// #0055ff (rgb 0,85,255). Geometry is in document pixels (a half-letter
// page is 3300×5100) and the default fit-zoom scales it down, so tests use
// large coordinates and probe the canvas backing store directly: the
// outline ink must be present on each union edge and absent outside it.

async function addRectLayer(page, { x, y, w, h, rotation = 0, name = 'Rect' }) {
  return page.evaluate(async ({ x, y, w, h, rotation, name }) => {
    const { LayerManager } = await import('/src/app/layer-manager.js');
    State.tool = 'shape-rect';
    await LayerManager.addShape({
      shapeHasFill: true,
      shapeHasStroke: false,
      shapeStrokeWidth: 4,
      shapeSides: 6,
      shapeIsStar: false,
      shapeStarRatio: 0.4,
    }, x, y, w, h);
    const l = State.layers.find(layer => layer.id === State.selectedId);
    if (rotation) l.rotation = rotation;
    if (l && name) l.name = name;
    return l.id;
  }, { x, y, w, h, rotation, name });
}

// Redraw the overlay, compute the union bounds of the selection, then scan
// the overlay canvas: `edgeProbes` are fractions along each union edge
// (must carry outline ink), `outsetProbes` are absolute document-pixel
// offsets pushed outward from each edge (must be empty of outline ink).
async function probeOutline(page, edgeProbes, outsetProbes) {
  return page.evaluate(async ({ edgeProbes, outsetProbes }) => {
    const { CANVAS_PAD } = await import('/src/app/constants.js');
    const { Renderer } = await import('/src/app/renderer.js');
    const { selectionBounds } = await import('/src/app/selection-bounds.js');
    Renderer.drawOverlay();
    const canvas = document.getElementById('interaction-overlay');
    const ctx = canvas.getContext('2d');
    const z = State.zoom;
    const pad = CANVAS_PAD * z;
    const scale = Renderer._overlayScale;
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const data = img.data;
    const W = canvas.width;
    const H = img.height;
    const isOutlineInk = (i) => {
      const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
      return a > 60 && r < 80 && g > 40 && g < 110 && b > 180;
    };
    const hasInkNear = (docX, docY) => {
      const bx = Math.round((docX * z + pad) * scale);
      const by = Math.round((docY * z + pad) * scale);
      if (bx < 0 || by < 0 || bx >= W || by >= H) return null;
      const rad = Math.ceil(6 * scale);
      for (let y = Math.max(0, by - rad); y <= Math.min(H - 1, by + rad); y++) {
        for (let x = Math.max(0, bx - rad); x <= Math.min(W - 1, bx + rad); x++) {
          if (isOutlineInk((y * W + x) * 4)) return true;
        }
      }
      return false;
    };
    const b = selectionBounds(
      State.layers.filter(l => State.selectedIds.includes(l.id) && l.visible !== false));
    const edge = (p) => hasInkNear(b.x + p.fx * b.width, b.y + p.fy * b.height);
    // Outset probes sit on an edge point, pushed outward by absolute
    // document pixels.
    const outset = (p) => hasInkNear(
      b.x + p.fx * b.width + (p.ox || 0),
      b.y + p.fy * b.height + (p.oy || 0),
    );
    return {
      bounds: b,
      edgeHits: edgeProbes.map(edge),
      outsetHits: outsetProbes.map(outset),
    };
  }, { edgeProbes, outsetProbes });
}

const EDGES = [
  { fx: 0.25, fy: 0 },  // top edge
  { fx: 0, fy: 0.25 },  // left edge
  { fx: 1, fy: 0.75 },  // right edge
  { fx: 0.75, fy: 1 },  // bottom edge
];

test.describe('Multi-selection outline', () => {
  test('draws one box at the outermost border of all selected layers', async ({ page }) => {
    await createProject(page, 'Multi Outline', { pageSize: 'half-letter', pageCount: 1 });
    const ids = [
      await addRectLayer(page, { x: 400, y: 800, w: 400, h: 400 }),
      await addRectLayer(page, { x: 2200, y: 3400, w: 400, h: 400 }),
      // A rotated layer whose corners stick out above both axis-aligned
      // layers: the outline must reach those furthest points too.
      await addRectLayer(page, { x: 1300, y: 600, w: 300, h: 300, rotation: 45 }),
    ];
    await page.evaluate((ids) => {
      State.selectedIds = ids;
      State.selectedId = ids[0];
    }, ids);

    const result = await probeOutline(
      page,
      EDGES,
      [
        { fx: 0.25, fy: 0, oy: -200 },  // above the top edge
        { fx: 0, fy: 0.25, ox: -200 },  // left of the left edge
        { fx: 1, fy: 0.75, ox: 200 },   // right of the right edge
        { fx: 0.75, fy: 1, oy: 200 },   // below the bottom edge
      ],
    );
    // The rotated layer must push the union above every axis-aligned
    // layer: a 45° 300×300 layer at y=600 reaches up to ≈ y 444.
    expect(result.bounds.y).toBeLessThan(600);
    expect(result.edgeHits.every(Boolean)).toBe(true);
    expect(result.outsetHits.every(v => v === false)).toBe(true);
  });

  test('draws the outline from a single selected layer and nothing beyond it', async ({ page }) => {
    await createProject(page, 'Single Outline', { pageSize: 'half-letter', pageCount: 1 });
    await addRectLayer(page, { x: 1200, y: 1500, w: 600, h: 500 });
    await page.evaluate(() => {
      State.selectedIds = [State.selectedId];
    });

    const result = await probeOutline(
      page,
      EDGES,
      [
        { fx: 0.25, fy: 0, oy: -150 },  // well outside the layer's own outline
        { fx: 0, fy: 0.25, ox: -150 },
        { fx: 1, fy: 0.75, ox: 150 },
        { fx: 0.75, fy: 1, oy: 150 },
      ],
    );
    expect(result.bounds).toEqual({ x: 1200, y: 1500, width: 600, height: 500 });
    expect(result.edgeHits.every(Boolean)).toBe(true);
    expect(result.outsetHits.every(v => v === false)).toBe(true);
  });

  test('outline follows the selection when a layer moves', async ({ page }) => {
    await createProject(page, 'Outline Drag', { pageSize: 'half-letter', pageCount: 1 });
    const ids = [
      await addRectLayer(page, { x: 800, y: 1200, w: 400, h: 400 }),
      await addRectLayer(page, { x: 2000, y: 3000, w: 400, h: 400 }),
    ];
    await page.evaluate((ids) => {
      State.selectedIds = ids;
      State.selectedId = ids[0];
    }, ids);

    const before = await page.evaluate(async () => {
      const { selectionBounds } = await import('/src/app/selection-bounds.js');
      return selectionBounds(State.layers.filter(l => State.selectedIds.includes(l.id)));
    });

    // Move the outermost layer the way the app's own drag does: the union
    // must extend to the new furthest point.
    await page.evaluate(() => {
      const l = State.layers.find(x => x.id === State.selectedIds[1]);
      l.x += 300;
      l.y -= 500;
    });

    const after = await page.evaluate(async () => {
      const { selectionBounds } = await import('/src/app/selection-bounds.js');
      return selectionBounds(State.layers.filter(l => State.selectedIds.includes(l.id)));
    });
    expect(after.x).toBe(before.x);
    expect(after.y).toBe(before.y);
    expect(after.width).toBe(before.width + 300);
    expect(after.height).toBe(before.height - 500);
  });
});
