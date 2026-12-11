/* ═══════════════════════════════════════════════════════════════════
   Layer Manager
   ═══════════════════════════════════════════════════════════════════ */

import { State } from './state.js';
import { DB } from './db.js';
import { Layer, textLayerName } from './layer.js';
import { ImageProcessor } from './image-processor.js';
import { Renderer } from './renderer.js';
import { hexToRgb } from '../utils/color.js';
import { clampDims, isAllocatable } from './canvas-limits.js';
import { RISO_COLORS, CANVAS_W, CANVAS_H, PAGE_SIZE_DIMS, inkNameForHex } from './constants.js';
import { UI } from './ui.js';
import { MaskEngine } from './mask-engine.js';
import { loadSvgImage } from './svg-utils.js';
import { decodeImageBlob } from './image-decode.js';
import { renderShapeLayerBitmap, isTwoToneShape, effectiveShapeColor, rerenderShapeLayer } from './shape-utils.js';
import { pushUndoState, pushUndoWithMask } from './undo.js';
import { PageManager } from './page-manager.js';
import { computeViewUnits } from './spread-manager.js';
import { ProjectIO } from './project-io.js';
import { differenceMaskDeletionIds } from './layer-link-utils.js';
import { defaultSepAngles, rebuildLayerSepPlates, makeSepPlate, sepPlateToCanvas } from './separation-methods.js';
import { processWorkerClient } from './process-worker-client.js';

// Long-edge cap for flatten's mask/bbox working resolution. Matches
// MaskEngine's mask cap so a painted mask can be read back 1:1.
const FLATTEN_MAX_DIM = 4096;
// Long-edge cap for the *baked* flatten output. A layer resized past the
// browser's canvas envelope used to hit flatten with multi-gigapixel
// bakes — the pipeline (render cache + processed copy + bake raster +
// crop, several canvases alive at once) then ran out of renderer memory
// and crashed the tab. An 8192-long-edge bake (≤67 MP) fits any real
// print while keeping the pipeline a few hundred MB instead of many GB.
const FLATTEN_BAKE_MAX_DIM = 8192;

/** Clamp a bake/print target into the bounded flatten envelope. */
function fitBakeDims(width, height) {
  let w = Math.max(1, Math.round(width));
  let h = Math.max(1, Math.round(height));
  const long = Math.max(w, h);
  if (long > FLATTEN_BAKE_MAX_DIM) {
    const s = FLATTEN_BAKE_MAX_DIM / long;
    w = Math.max(1, Math.floor(w * s));
    h = Math.max(1, Math.floor(h * s));
  }
  return { w, h };
}

export const LayerManager = {
  async addText(defaultText, x, y, w, h, { textMode = 'line' } = {}) {
    pushUndoState();
    const layer = new Layer({
      name: textLayerName(defaultText),
      isText: true,
      textMode: 'line',
      text: defaultText,
      x, y, width: w, height: h,
      naturalWidth: w, naturalHeight: h,
    });
    layer._dirty = true;

    State.layers.push(layer);
    State.selectedId = layer.id;
    State.selectedIds = [layer.id];

    await DB.put('layers', layer.toRecord());
    await PageManager.saveActivePage();

    document.getElementById('no-layer-msg').style.display = 'none';
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
    return layer;
  },

  // Creates a shape layer from tool state + the given shape properties
  // (shapeStrokeWidth is expected in DOCUMENT pixels — see events.js),
  // renders its bitmap from geometry, and persists it.
  async addShape(shapeProps = {}, x, y, w, h) {
    pushUndoState();
    const toolNames = {
      'shape-rect': 'Rectangle', 'shape-ellipse': 'Ellipse',
      'shape-poly': State.shapeIsStar ? 'Star' : 'Polygon',
    };
    const layer = new Layer({
      name: toolNames[State.tool] || 'Shape',
      x, y, width: w, height: h,
      naturalWidth: w, naturalHeight: h,
      isShape: true,
      shapeType: State.tool,
      shapeHasFill: shapeProps.shapeHasFill ?? State.shapeMode !== 'outline',
      shapeHasStroke: shapeProps.shapeHasStroke ?? State.shapeMode === 'outline',
      shapeStrokeWidth: shapeProps.shapeStrokeWidth ?? Math.max(1, State.shapeStrokeWidth / State.zoom),
      shapeStrokeColor: '#010101',
      shapeFillColor: '#010101',
      shapeSides: shapeProps.shapeSides ?? State.shapeSides,
      shapeIsStar: shapeProps.shapeIsStar ?? State.shapeIsStar,
      shapeStarRatio: shapeProps.shapeStarRatio ?? State.shapeStarRatio,
    });
    layer._originalCanvas = renderShapeLayerBitmap(layer);
    MaskEngine.initMask(layer);
    State.layers.push(layer);
    State.selectedId = layer.id;
    State.selectedIds = [layer.id];
    // The layer is fully live for rendering and interaction right now; its
    // PNG encodes + IndexedDB writes run in the background (the encodes via
    // the process worker) so a full-page shape does not stall the commit
    // between mouseup and the first repaint. The persistence landing a
    // moment later mirrors DB.saveMask's existing fire-and-forget cadence.
    document.getElementById('no-layer-msg').style.display = 'none';
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
    this._persistNewLayer(layer).catch(err => console.error('shape persist failed:', err));
  },

  /**
   * Encode + persist a freshly created layer without blocking the
   * committing gesture. Encodes run in the process worker (PNG encode of
   * megapixel-class bitmaps); the IndexedDB writes and the page save fire
   * once both blobs are ready.
   */
  async _persistNewLayer(layer) {
    const [imageBlob, maskBlob] = await Promise.all([
      layer._originalCanvas
        ? processWorkerClient.encodeCanvas(layer._originalCanvas)
          .catch(() => layer._originalCanvas.convertToBlob({ type: 'image/png' }))
        : Promise.resolve(null),
      layer._maskCanvas
        ? processWorkerClient.encodeCanvas(layer._maskCanvas)
          .catch(() => layer._maskCanvas.convertToBlob({ type: 'image/png' }))
        : Promise.resolve(null),
    ]);
    await DB.put('layers', layer.toRecord());
    if (imageBlob) await DB.put('imageBlobs', { layerId: layer.id, blob: imageBlob });
    if (maskBlob) await DB.put('maskBlobs', { layerId: layer.id, blob: maskBlob });
    await PageManager.saveActivePage();
  },

  async addFromFile(file) {
    pushUndoState();
    // Use the active page's dimensions for scaling/centering so layers imported
    // in spread view are positioned relative to their page, not the spread canvas.
    const activePage = State.pages?.find(p => p.id === State.pageId);
    const pageW = activePage ? activePage.width : CANVAS_W;
    const pageH = activePage ? activePage.height : CANVAS_H;

    const isSvg = file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg');
    if (isSvg) {
      const text = await file.text();
      const { img } = await loadSvgImage(text);
      // Browser intrinsic size is at 96 DPI; scale to document 600 DPI
      const dpiScale = 600 / 96;
      const nw = Math.round(img.naturalWidth * dpiScale);
      const nh = Math.round(img.naturalHeight * dpiScale);
      const scale = Math.min(1, pageW / nw, pageH / nh);
      const w = Math.round(nw * scale), h = Math.round(nh * scale);
      const layer = new Layer({
        name: file.name.replace(/\.[^.]+$/, ''),
        x: Math.round((pageW - w) / 2),
        y: Math.round((pageH - h) / 2),
        width: w, height: h,
        naturalWidth: nw, naturalHeight: nh,
        isSvg: true,
      });
      layer._svgImage = img;
      layer._svgText = text;
      MaskEngine.initMask(layer);

      State.layers.push(layer);
      State.selectedId = layer.id;
      State.selectedIds = [layer.id];

      await DB.put('layers', layer.toRecord());
      await DB.put('imageBlobs', { layerId: layer.id, blob: file });
      await DB.put('maskBlobs', { layerId: layer.id, blob: await layer._maskCanvas.convertToBlob({ type: 'image/png' }) });
      await PageManager.saveActivePage();

      document.getElementById('no-layer-msg').style.display = 'none';
      UI.refreshLayerList();
      UI.refreshProperties();
      Renderer.schedule();
      return;
    }

    const bmp = await decodeImageBlob(file);
    const nw = bmp.naturalWidth, nh = bmp.naturalHeight;
    const scale = Math.min(1, pageW / nw, pageH / nh);
    const w = Math.round(nw * scale), h = Math.round(nh * scale);
    const layer = new Layer({
      name: file.name.replace(/\.[^.]+$/, ''),
      x: Math.round((pageW - w) / 2),
      y: Math.round((pageH - h) / 2),
      width: w, height: h,
      naturalWidth: nw, naturalHeight: nh,
    });
    const orig = new OffscreenCanvas(nw, nh);
    const ctx = orig.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, nw, nh);
    ctx.drawImage(bmp, 0, 0);
    layer._originalCanvas = orig;
    MaskEngine.initMask(layer);

    State.layers.push(layer);
    State.selectedId = layer.id;
    State.selectedIds = [layer.id];

    await DB.put('layers', layer.toRecord());
    await DB.put('imageBlobs', { layerId: layer.id, blob: file });
    await DB.put('maskBlobs', { layerId: layer.id, blob: await layer._maskCanvas.convertToBlob({ type: 'image/png' }) });
    await PageManager.saveActivePage();

    document.getElementById('no-layer-msg').style.display = 'none';
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  async addColorSeparation(file) {
    pushUndoState();
    const MAX_SEP_DIM = 1500; // cap decomposition resolution for speed

    const dialog = document.getElementById('color-sep-loading-dialog');
    const statusEl = document.getElementById('color-sep-status');
    const previewEl = document.getElementById('color-sep-preview');

    // Show preview
    const previewUrl = URL.createObjectURL(file);
    previewEl.src = previewUrl;
    previewEl.style.display = 'block';
    statusEl.textContent = 'Preparing image…';
    dialog.classList.remove('hidden');

    // Let browser paint the modal before heavy work
    await new Promise(r => setTimeout(r, 50));

    try {
      const bmp = await decodeImageBlob(file);
      const origW = bmp.naturalWidth, origH = bmp.naturalHeight;
      const scale = Math.min(1, CANVAS_W / origW, CANVAS_H / origH);
      const w = Math.round(origW * scale), h = Math.round(origH * scale);

      // Cap source resolution for decomposition to keep WASM fast
      let srcW = origW, srcH = origH;
      if (Math.max(srcW, srcH) > MAX_SEP_DIM) {
        const ds = MAX_SEP_DIM / Math.max(srcW, srcH);
        srcW = Math.round(srcW * ds);
        srcH = Math.round(srcH * ds);
      }

      statusEl.textContent = `Decomposing ${srcW}×${srcH} into riso plates…`;
      await new Promise(r => setTimeout(r, 10));

      // Extract RGBA data at capped resolution
      const sourceCanvas = new OffscreenCanvas(srcW, srcH);
      const sCtx = sourceCanvas.getContext('2d');
      sCtx.fillStyle = 'white';
      sCtx.fillRect(0, 0, srcW, srcH);
      sCtx.drawImage(bmp, 0, 0, srcW, srcH);
      const imageData = sCtx.getImageData(0, 0, srcW, srcH);

      // Build riso color array (exclude white)
      const risoColors = [];
      for (const rc of RISO_COLORS) {
        if (rc.hex === '#FFFFFF') continue;
        const { r, g, b } = hexToRgb(rc.hex);
        risoColors.push(r, g, b);
      }

      // Run WASM decomposition using pre-built LUT (fast, non-blocking).
      // The engine returns packed grayscale plates (one byte per pixel
      // per ink) — stored as-is; RGBA plate canvases are materialized on
      // demand, one at a time, when drawn.
      const numColors = RISO_COLORS.filter(c => c.hex !== '#FFFFFF').length;
      const plateBuffer = window.separateColorsWithLut(imageData.data, srcW, srcH, window.colorSepLut, 16, numColors);

      statusEl.textContent = 'Building plates…';
      await new Promise(r => setTimeout(r, 10));

      const separationColors = RISO_COLORS.filter(c => c.hex !== '#FFFFFF').map(c => c.hex);
      const pixelCount = srcW * srcH;
      const separationPlates = new Map();
      for (let i = 0; i < separationColors.length; i++) {
        separationPlates.set(
          separationColors[i],
          makeSepPlate(srcW, srcH, plateBuffer.subarray(i * pixelCount, (i + 1) * pixelCount))
        );
      }

      const layer = new Layer({
        name: 'Sep: ' + file.name.replace(/\.[^.]+$/, ''),
        x: Math.round((CANVAS_W - w) / 2),
        y: Math.round((CANVAS_H - h) / 2),
        width: w, height: h,
        naturalWidth: srcW, naturalHeight: srcH,
        isColorSeparation: true,
        separationColors,
        separationStyle: 'lut',
        halftoneType: 'grayscale',
        halftoneSize: 12,
        halftoneAngle: 45,
        // Spectrolite default per-ink screen angles (for the 'screen'
        // halftone type); classic riso angles, cycling extra angles when
        // the palette holds more inks.
        sepAngles: defaultSepAngles(separationColors),
        sepPaletteDefault: separationColors.slice(),
      });
      layer.separationPlates = separationPlates;
      // Store source image so we can rebuild plates on load
      layer._originalCanvas = sourceCanvas;
      MaskEngine.initMask(layer);

      State.layers.push(layer);
      State.selectedId = layer.id;
      State.selectedIds = [layer.id];

      await DB.put('layers', layer.toRecord());
      await DB.put('imageBlobs', { layerId: layer.id, blob: file });
      await DB.put('maskBlobs', { layerId: layer.id, blob: await layer._maskCanvas.convertToBlob({ type: 'image/png' }) });
      await PageManager.saveActivePage();

      document.getElementById('no-layer-msg').style.display = 'none';
      UI.refreshLayerList();
      UI.refreshProperties();
      Renderer.schedule();
    } finally {
      dialog.classList.add('hidden');
      previewEl.style.display = 'none';
      previewEl.src = '';
      URL.revokeObjectURL(previewUrl);
    }
  },

  /**
   * Rebuild a decoded image blob at a layer's natural size (white base +
   * downscaled draw), the same way PageManager.hydrateLayer restores
   * _originalCanvas from a stored imageBlobs record.
   */
  async _originalCanvasFromBlob(blob, layer) {
    const bmp = await decodeImageBlob(blob);
    const w = layer.naturalWidth, h = layer.naturalHeight;
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    return canvas;
  },

  /**
   * Rebuild color-separation plates from a freshly imported layer's
   * _originalCanvas (mirrors PageManager._rebuildSeparationPlates).
   */
  _rebuildImportedSeparationPlates(layer) {
    const source = layer._originalCanvas;
    if (!source) return;
    rebuildLayerSepPlates(layer, source);
  },

  /**
   * Import Menu Project: rebuild a downloaded project zip's pages as layers
   * on the CURRENT page. A single-page source behaves like one image; a
   * multi-page source stacks ALL pages vertically in page order (each page's
   * layers offset down by the cumulative height of the previous source pages
   * plus a fixed gap). Every imported layer gets a fresh id, the current
   * project/page, one shared importedGroupId, and symmetric all-pairs
   * linkedIds so the whole stack moves/scales as a unit until it is split
   * apart. The stack is scaled (only if oversized) and centered on the
   * canvas like an imported image; naturalWidth/naturalHeight are left
   * untouched. Invalid or empty zips alert and add nothing.
   */
  async importProjectAsLayers(file) {
    // Parse first — invalid zips must not touch state.
    let parsed;
    try {
      parsed = await ProjectIO.parseZip(file);
    } catch (err) {
      console.error(err);
      alert('Could not import project: ' + (err?.message || 'not a Super Collage project file.'));
      return [];
    }

    const srcPages = parsed.pages || [];
    // Logical page order: project.pageOrder is authoritative — manifest.pages
    // comes out of IndexedDB in uuid key order, NOT page order. Any page
    // missing from pageOrder is appended at the end.
    const pageOrder = (parsed.project && parsed.project.pageOrder) || [];
    const orderedPages = pageOrder.length
      ? pageOrder.map(id => srcPages.find(p => p.id === id)).filter(Boolean)
          .concat(srcPages.filter(p => !pageOrder.includes(p.id)))
      : srcPages;
    // Group layers by source page in logical order (per-page stacking order
    // is preserved inside each bucket).
    const buckets = orderedPages
      .map(page => ({ page, entries: parsed.layerEntries.filter(e => e.record.pageId === page.id) }))
      .filter(b => b.entries.length > 0);
    if (!buckets.length && parsed.layerEntries.length) {
      // Degenerate manifest (layers without a matching page record) —
      // import everything as one bucket rather than nothing.
      buckets.push({ page: srcPages[0] || null, entries: parsed.layerEntries });
    }
    if (!buckets.length) {
      alert('That project has no layers to import — nothing to do.');
      return [];
    }

    // Source page dimensions: page record → project page size → letter.
    // (Mirrors ProjectManager._resolveProjectDims.)
    let projW = 0, projH = 0;
    {
      const proj = parsed.project || {};
      const dims = PAGE_SIZE_DIMS[proj.pageSize];
      let w = dims ? dims.w : 0, h = dims ? dims.h : 0;
      if (proj.pageSize === 'custom' && proj.customW && proj.customH) {
        w = proj.customW; h = proj.customH;
      }
      if (!w || !h) { w = PAGE_SIZE_DIMS['letter'].w; h = PAGE_SIZE_DIMS['letter'].h; }
      if (proj.orientation === 'landscape' && h > w) [w, h] = [h, w];
      projW = w; projH = h;
    }
    const heightOf = page => (page && page.height) ? page.height : projH;

    // Stack source pages vertically: page N's content sits below the
    // cumulative height of the previous pages plus a fixed gap (in source
    // coordinates; the group is fitted/centered as a whole afterwards).
    const PAGE_GAP = 400;
    const yOffsetByPage = new Map();
    let cum = 0;
    buckets.forEach((b, i) => {
      if (b.page) yOffsetByPage.set(b.page.id, cum);
      cum += heightOf(b.page) + (i < buckets.length - 1 ? PAGE_GAP : 0);
    });
    const pageLayers = buckets.flatMap(b => b.entries);

    pushUndoState();

    // Progress modal, same pattern as color separation.
    const dialog = document.getElementById('color-sep-loading-dialog');
    const statusEl = document.getElementById('color-sep-status');
    const previewEl = document.getElementById('color-sep-preview');
    if (dialog && statusEl) {
      if (previewEl) previewEl.style.display = 'none';
      statusEl.textContent = 'Importing project as layers…';
      dialog.classList.remove('hidden');
      await new Promise(r => setTimeout(r, 50));
    }

    const importedGroupId = crypto.randomUUID();
    const imported = [];
    try {
      // Fit + center the source group's bounding box on the current canvas,
      // exactly like an oversized imported image is handled. Natural sizes
      // are deliberately not scaled.
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const e of pageLayers) {
        const r = e.record;
        const yOff = yOffsetByPage.get(r.pageId) || 0;
        minX = Math.min(minX, r.x);
        minY = Math.min(minY, r.y + yOff);
        maxX = Math.max(maxX, r.x + r.width);
        maxY = Math.max(maxY, r.y + yOff + r.height);
      }
      const fit = Math.min(1, CANVAS_W / (maxX - minX), CANVAS_H / (maxY - minY));
      const offX = (CANVAS_W - (maxX - minX) * fit) / 2 - minX * fit;
      const offY = (CANVAS_H - (maxY - minY) * fit) / 2 - minY * fit;

      const idMap = new Map();
      const idOf = srcId => {
        if (!idMap.has(srcId)) idMap.set(srcId, crypto.randomUUID());
        return idMap.get(srcId);
      };
      const projectId = State.project.id;
      const pageId = State.pageId;

      for (const e of pageLayers) {
        const src = e.record;
        const yOff = yOffsetByPage.get(src.pageId) || 0;
        const layer = new Layer({
          ...src,
          id: idOf(src.id),
          projectId,
          pageId,
          x: src.x * fit + offX,
          y: (src.y + yOff) * fit + offY,
          width: src.width * fit,
          height: src.height * fit,
          name: src.name || 'Imported Layer',
          importedGroupId,
          linkedIds: [],
        });
        layer._importedImageBlob = e.imageBlob || null;

        if (!layer.isText && e.imageBlob) {
          if (layer.isSvg) {
            const { text, img } = await loadSvgImage(e.imageBlob);
            layer._svgText = text;
            layer._svgImage = img;
          } else {
            layer._originalCanvas = await this._originalCanvasFromBlob(e.imageBlob, layer);
            if (layer.isColorSeparation) this._rebuildImportedSeparationPlates(layer);
          }
        }

        if (e.maskBlob) {
          await MaskEngine.loadMask(layer, e.maskBlob);
        } else {
          MaskEngine.initMask(layer);
        }

        imported.push(layer);
      }

      // Remap in-group mask relationships to the fresh ids.
      for (const layer of imported) {
        layer.imageMaskIds = (layer.imageMaskIds || []).map(id => idMap.get(id)).filter(Boolean);
        layer.isMaskFor = layer.isMaskFor ? (idMap.get(layer.isMaskFor) || null) : null;
      }

      // Symmetric all-pairs linking so the whole group moves/scales as one.
      for (const layer of imported) {
        layer.linkedIds = imported.filter(m => m.id !== layer.id).map(m => m.id);
      }

      for (const layer of imported) {
        State.layers.push(layer);
      }
      State.selectedId = imported[imported.length - 1].id;
      State.selectedIds = imported.map(l => l.id);

      for (const layer of imported) {
        layer._dirty = true;
        await DB.put('layers', layer.toRecord());
        if (!layer.isText && layer._importedImageBlob) {
          await DB.put('imageBlobs', { layerId: layer.id, blob: layer._importedImageBlob });
        }
        await DB.saveMask(layer); // text layers have no _maskCanvas: no-op
      }

      await PageManager.saveActivePage();
      document.getElementById('no-layer-msg').style.display = 'none';
      UI.refreshLayerList();
      UI.refreshProperties();
      Renderer.schedule();
    } finally {
      if (dialog) dialog.classList.add('hidden');
      if (previewEl) {
        previewEl.style.display = 'none';
        previewEl.src = '';
      }
    }

    return imported.map(l => l.id);
  },

  async _deleteOne(layerId, preferredIdx = null) {
    const idx = State.layers.findIndex(l => l.id === layerId);
    if (idx === -1) return preferredIdx;
    const toDelete = State.layers[idx];
    // Clean up mask relationships on the paired layer(s)
    for (const maskId of (toDelete.imageMaskIds || [])) {
      const maskLayer = State.layers.find(l => l.id === maskId);
      if (maskLayer) { maskLayer.isMaskFor = null; await DB.saveLayer(maskLayer); }
    }
    if (toDelete.isMaskFor) {
      const baseLayer = State.layers.find(l => l.id === toDelete.isMaskFor);
      if (baseLayer) {
        baseLayer.imageMaskIds = (baseLayer.imageMaskIds || []).filter(id => id !== toDelete.id);
        await DB.saveLayer(baseLayer);
      }
    }
    State.layers.splice(idx, 1);
    // Remove this layer from any remaining layers' link lists.
    for (const l of State.layers) {
      if ((l.linkedIds || []).includes(layerId)) {
        l.linkedIds = l.linkedIds.filter(id => id !== layerId);
        await DB.saveLayer(l);
      }
    }
    await DB.del('layers', layerId);
    await DB.del('imageBlobs', layerId);
    await DB.del('maskBlobs', layerId);
    return preferredIdx == null ? idx : preferredIdx;
  },

  async delete(layerId) {
    return this.deleteMany([layerId]);
  },

  async deleteMany(layerIds) {
    // Difference masks cascade: removing the mask (or a color copy)
    // removes the whole mask + color overlay, so no ghost of the
    // deleted mask's color survives and the masked base stays on its own.
    const ids = differenceMaskDeletionIds(layerIds)
      .filter(id => State.layers.some(l => l.id === id));
    if (!ids.length) return;
    pushUndoState();
    // Prefer a fallback near the topmost deleted layer in the stack.
    let fallbackIdx = -1;
    for (const id of ids) {
      const i = State.layers.findIndex(l => l.id === id);
      if (i > fallbackIdx) fallbackIdx = i;
    }
    for (const id of ids) {
      await this._deleteOne(id);
    }
    State.selectedIds = State.selectedIds.filter(id => !ids.includes(id) && State.layers.some(l => l.id === id));
    if (!State.selectedIds.length) {
      const fallback = State.layers[Math.min(Math.max(fallbackIdx, 0), State.layers.length - 1)]?.id || null;
      State.selectedId = fallback;
      State.selectedIds = fallback ? [fallback] : [];
    } else {
      State.selectedId = State.selectedIds.includes(State.selectedId)
        ? State.selectedId
        : State.selectedIds[State.selectedIds.length - 1];
    }
    await PageManager.saveActivePage();
    if (!State.layers.length) document.getElementById('no-layer-msg').style.display = '';
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  async duplicate(layerId) {
    pushUndoState();
    const src = State.layers.find(l => l.id === layerId);
    if (!src) return;

    const layer = new Layer({ ...src.toRecord(), id: undefined, name: src.name + ' copy', x: src.x + 20, y: src.y + 20, linkedIds: [] });

    if (src.isText) {
      // Text layers have no image blob — just mark dirty so the renderer re-renders text
      layer._dirty = true;
      MaskEngine.initMask(layer);
    } else {
      const imgRec = await DB.get('imageBlobs', layerId);
      if (!imgRec) return;

      if (src.isSvg) {
        // SVG layers stay vector: the stored blob is the source file and
        // drawing goes through a live <img>. createImageBitmap() cannot
        // decode an SVG blob at all, so rehydrate the image the same way
        // opening/importing a project does instead of rasterizing.
        const { text, img } = await loadSvgImage(imgRec.blob);
        layer._svgText = text;
        layer._svgImage = img;
        layer._dirty = true;
      } else {
        layer._originalCanvas = await this._originalCanvasFromBlob(imgRec.blob, layer);

        // Rebuild separation plates for color separation layers
        if (src.isColorSeparation) {
          // Uses the layer's Spectrolite separation method + stored ink list
          rebuildLayerSepPlates(layer, layer._originalCanvas);
        }
      }

      if (src._maskCanvas) {
        // Copy at *mask* resolution: the source mask is capped at 4096 on
        // its long edge, so allocating at natural size both mis-places the
        // copy and, for oversized layers, builds the dead 0x0 canvas whose
        // convertToBlob() throws.
        const { w, h } = MaskEngine.maskDims(layer);
        const mc = new OffscreenCanvas(w, h);
        mc.getContext('2d').drawImage(src._maskCanvas, 0, 0, w, h);
        layer._maskCanvas = mc;
      } else {
        MaskEngine.initMask(layer);
      }

      await DB.put('imageBlobs', { layerId: layer.id, blob: imgRec.blob });
      await DB.put('maskBlobs', { layerId: layer.id, blob: await layer._maskCanvas.convertToBlob({ type: 'image/png' }) });
    }

    const insertIdx = State.layers.findIndex(l => l.id === layerId);
    State.layers.splice(insertIdx + 1, 0, layer);
    State.selectedId = layer.id;
    State.selectedIds = [layer.id];
    await DB.put('layers', layer.toRecord());
    await PageManager.saveActivePage();
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  /**
   * Split imported project: ungroup the imported-project group the selected
   * layer belongs to. Clears every linkedIds pair among the group's members
   * and clears importedGroupId on all of them — no layers are deleted, and
   * afterward every member moves/scales independently.
   */
  async splitImportedProject(layerId) {
    pushUndoState();
    const sel = State.layers.find(l => l.id === layerId);
    if (!sel || !sel.importedGroupId) return;
    const members = State.layers.filter(l => l.importedGroupId === sel.importedGroupId);
    if (members.length < 2) return;

    const memberIds = new Set(members.map(m => m.id));
    for (const m of members) {
      m.linkedIds = (m.linkedIds || []).filter(id => !memberIds.has(id));
      m.importedGroupId = null;
      m._dirty = true;
      await DB.saveLayer(m);
    }

    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  async splitColorSeparation(layerId) {
    pushUndoState();
    const src = State.layers.find(l => l.id === layerId);
    if (!src || !src.isColorSeparation) return;

    // Clean up mask relationships the same way delete() does.
    for (const maskId of (src.imageMaskIds || [])) {
      const maskLayer = State.layers.find(l => l.id === maskId);
      if (maskLayer) { maskLayer.isMaskFor = null; await DB.saveLayer(maskLayer); }
    }
    if (src.isMaskFor) {
      const baseLayer = State.layers.find(l => l.id === src.isMaskFor);
      if (baseLayer) {
        baseLayer.imageMaskIds = (baseLayer.imageMaskIds || []).filter(id => id !== src.id);
        await DB.saveLayer(baseLayer);
      }
    }

    const sourceIdx = State.layers.findIndex(l => l.id === layerId);
    const newLayers = [];

    for (const colorHex of src.separationColors) {
      const plateStore = src.separationPlates.get(colorHex);
      if (!plateStore) continue;
      // Plates are stored grayscale; expand just this one to a canvas.
      const plate = sepPlateToCanvas(plateStore);

      const colorName = inkNameForHex(colorHex);
      const rec = src.toRecord();

      const newLayer = new Layer({
        ...rec,
        id: undefined,
        name: src.name + ' ' + colorName,
        isColorSeparation: false,
        color: colorHex,
        colorMode: 'solid',
        halftoneType: rec.halftoneType,
        halftoneSize: rec.halftoneSize,
        halftoneAngle: (rec.halftoneAngle + (ImageProcessor._separationAngles[colorHex] || 0)) % 180,
        separationColors: [],
        linkedIds: [],
      });
      newLayer.naturalWidth = plate.width;
      newLayer.naturalHeight = plate.height;

      const orig = new OffscreenCanvas(plate.width, plate.height);
      orig.getContext('2d').drawImage(plate, 0, 0);
      newLayer._originalCanvas = orig;

      if (src._maskCanvas) {
        const mc = new OffscreenCanvas(src._maskCanvas.width, src._maskCanvas.height);
        mc.getContext('2d').drawImage(src._maskCanvas, 0, 0);
        newLayer._maskCanvas = mc;
      } else {
        MaskEngine.initMask(newLayer);
      }
      newLayer._dirty = true;

      await DB.put('layers', newLayer.toRecord());
      await DB.put('imageBlobs', { layerId: newLayer.id, blob: await orig.convertToBlob({ type: 'image/png' }) });
      await DB.put('maskBlobs', { layerId: newLayer.id, blob: await newLayer._maskCanvas.convertToBlob({ type: 'image/png' }) });

      newLayers.push(newLayer);
    }

    // Remove the original color-separation layer.
    State.layers.splice(sourceIdx, 1);
    await DB.del('layers', layerId);
    await DB.del('imageBlobs', layerId);
    await DB.del('maskBlobs', layerId);

    // Insert the new per-color layers at the original stacking position.
    State.layers.splice(sourceIdx, 0, ...newLayers);

    State.selectedId = newLayers[0]?.id || null;
    State.selectedIds = newLayers[0] ? [newLayers[0].id] : [];

    await PageManager.saveActivePage();
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  // Splits a two-tone shape (distinct fill + border inks) into two separate
  // parametric shape layers — one carrying only the fill body (inked with
  // shapeFillColor), one carrying only the border ring (inked with
  // shapeStrokeColor). Both keep the source geometry, so the parts stay
  // aligned, and each remains a fully editable shape (resize, recolor,
  // border width, etc.). Mirrors splitColorSeparation for images.
  async splitTwoToneShape(layerId) {
    pushUndoState();
    const src = State.layers.find(l => l.id === layerId);
    if (!src || !isTwoToneShape(src)) return;

    // Clean up mask relationships the same way delete() does.
    for (const maskId of (src.imageMaskIds || [])) {
      const maskLayer = State.layers.find(l => l.id === maskId);
      if (maskLayer) { maskLayer.isMaskFor = null; await DB.saveLayer(maskLayer); }
    }
    if (src.isMaskFor) {
      const baseLayer = State.layers.find(l => l.id === src.isMaskFor);
      if (baseLayer) {
        baseLayer.imageMaskIds = (baseLayer.imageMaskIds || []).filter(id => id !== src.id);
        await DB.saveLayer(baseLayer);
      }
    }

    const sourceIdx = State.layers.findIndex(l => l.id === layerId);
    const newLayers = [];

    const partSpecs = [
      { suffix: ' Fill', apply: rec => { rec.shapeHasStroke = false; } },
      { suffix: ' Border', apply: rec => { rec.shapeHasFill = false; } },
    ];
    for (const { suffix, apply } of partSpecs) {
      const rec = src.toRecord();
      apply(rec);
      const newLayer = new Layer({
        ...rec,
        id: undefined,
        name: src.name + suffix,
        linkedIds: [],
      });
      // Sync the main ink color and regenerate the bitmap from geometry.
      newLayer.color = effectiveShapeColor(newLayer);
      newLayer._dirty = true;
      if (src._maskCanvas) {
        const mc = new OffscreenCanvas(src._maskCanvas.width, src._maskCanvas.height);
        mc.getContext('2d').drawImage(src._maskCanvas, 0, 0);
        newLayer._maskCanvas = mc;
      } else {
        MaskEngine.initMask(newLayer);
      }
      // Renders this part's bitmap from geometry and persists the layer record
      // + artwork blob. The single-ink pipeline now colorizes it correctly.
      await rerenderShapeLayer(newLayer);
      await DB.put('maskBlobs', { layerId: newLayer.id, blob: await newLayer._maskCanvas.convertToBlob({ type: 'image/png' }) });
      newLayers.push(newLayer);
    }

    // Remove the original two-tone shape.
    State.layers.splice(sourceIdx, 1);
    await DB.del('layers', layerId);
    await DB.del('imageBlobs', layerId);
    await DB.del('maskBlobs', layerId);

    // Insert the fill/border layers at the original stacking position.
    State.layers.splice(sourceIdx, 0, ...newLayers);

    State.selectedId = newLayers[0]?.id || null;
    State.selectedIds = newLayers[0] ? [newLayers[0].id] : [];

    await PageManager.saveActivePage();
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  // Spawns a sibling shape layer carrying only the requested part ('fill'
  // body or 'border' ring) with the same geometry as the source shape.
  // Shapes are one-part-per-layer — each ink lives on its own layer — so
  // switching a fill shape to Border adds an outline layer above it while
  // the inside stays on its original layer, and adding Fill to an outline
  // gives it a body underneath. Selecting the part a layer already has is a
  // no-op.
  async spawnShapePart(layerId, part) {
    pushUndoState();
    const src = State.layers.find(l => l.id === layerId);
    if (!src || !src.isShape) return;
    const wantFill = part === 'fill';
    if (wantFill ? src.shapeHasFill : src.shapeHasStroke) return;

    const rec = src.toRecord();
    rec.shapeHasFill = wantFill;
    rec.shapeHasStroke = !wantFill;
    if (!wantFill && !rec.shapeStrokeWidth) rec.shapeStrokeWidth = 4;

    const newLayer = new Layer({
      ...rec,
      id: undefined,
      name: src.name + (wantFill ? ' Fill' : ' Border'),
      linkedIds: [],
    });
    // Sync the main ink color and render this part's bitmap from geometry.
    newLayer.color = effectiveShapeColor(newLayer);
    newLayer._dirty = true;
    if (src._maskCanvas) {
      const mc = new OffscreenCanvas(src._maskCanvas.width, src._maskCanvas.height);
      mc.getContext('2d').drawImage(src._maskCanvas, 0, 0);
      newLayer._maskCanvas = mc;
    } else {
      MaskEngine.initMask(newLayer);
    }
    await rerenderShapeLayer(newLayer);
    await DB.put('maskBlobs', { layerId: newLayer.id, blob: await newLayer._maskCanvas.convertToBlob({ type: 'image/png' }) });

    // Insert adjacent to the source: outlines stack above their body,
    // bodies sit beneath their outline.
    const insertIdx = State.layers.indexOf(src) + (wantFill ? 0 : 1);
    State.layers.splice(insertIdx, 0, newLayer);
    State.selectedId = newLayer.id;
    State.selectedIds = [newLayer.id];

    await PageManager.saveActivePage();
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  move(layerId, delta) {
    pushUndoState();
    const layer = State.layers.find(l => l.id === layerId);
    if (!layer) return;
    // Resolve to base layer of this group
    const baseId = layer.isMaskFor || layer.id;
    const base = State.layers.find(l => l.id === baseId);
    const groupIds = new Set([baseId, ...((base?.imageMaskIds) || [])]);

    if (groupIds.size > 1) {
      const indices = [...groupIds]
        .map(id => State.layers.findIndex(l => l.id === id))
        .filter(i => i !== -1)
        .sort((a, b) => a - b);
      const minIdx = indices[0];
      const count = indices[indices.length - 1] - minIdx + 1;
      const group = State.layers.splice(minIdx, count);
      const targetIdx = Math.max(0, Math.min(State.layers.length, minIdx + delta));
      State.layers.splice(targetIdx, 0, ...group);
    } else {
      const idx = State.layers.findIndex(l => l.id === layerId);
      if (idx === -1) return;
      const newIdx = Math.max(0, Math.min(State.layers.length - 1, idx + delta));
      if (newIdx === idx) return;
      const [l] = State.layers.splice(idx, 1);
      State.layers.splice(newIdx, 0, l);
    }

    PageManager.saveActivePage();
    UI.refreshLayerList();
    Renderer.schedule();
  },

  moveToIndex(layerId, targetStateIndex) {
    const layer = State.layers.find(l => l.id === layerId);
    if (!layer) return;
    // Resolve to base layer of this group
    const baseId = layer.isMaskFor || layer.id;
    const base = State.layers.find(l => l.id === baseId);
    const groupIds = new Set([baseId, ...((base?.imageMaskIds) || [])]);

    const indices = [...groupIds]
      .map(id => State.layers.findIndex(l => l.id === id))
      .filter(i => i !== -1)
      .sort((a, b) => a - b);
    const sourceStart = indices[0];
    const sourceEnd = indices[indices.length - 1] + 1; // exclusive
    const count = sourceEnd - sourceStart;

    // Dropping inside the same group is a no-op
    if (targetStateIndex >= sourceStart && targetStateIndex <= sourceEnd) return;

    pushUndoState();
    const group = State.layers.splice(sourceStart, count);

    // targetStateIndex was computed against the original array; adjust for removed group
    let insertIdx = targetStateIndex;
    if (targetStateIndex > sourceStart) insertIdx -= count;
    insertIdx = Math.max(0, Math.min(State.layers.length, insertIdx));

    State.layers.splice(insertIdx, 0, ...group);

    PageManager.saveActivePage();
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  async moveToPage(layerId, targetPageId) {
    const layer = State.layers.find(l => l.id === layerId);
    if (!layer || layer.pageId === targetPageId) return;

    // Resolve to the base layer of this mask group so image-mask relationships
    // stay intact. Both the base and all of its masks move together.
    const baseId = layer.isMaskFor || layer.id;
    const base = State.layers.find(l => l.id === baseId);
    const groupIds = new Set([baseId, ...((base?.imageMaskIds) || [])]);

    const groupLayers = [];
    for (const id of groupIds) {
      const l = State.layers.find(x => x.id === id);
      if (l) groupLayers.push(l);
    }

    // Detect same-spread moves so we can keep the layer in the active view.
    let sameSpreadRightPageId = null;
    if (State.spreadView && State.unitId && State.project?.pageOrder) {
      const units = computeViewUnits(State.project.pageOrder, State.project.booklet?.binding);
      const unit = units.find(u => u.id === State.unitId);
      if (unit?.type === 'spread') sameSpreadRightPageId = unit.rightPageId;
    }
    const sameSpread = State.spreadView &&
      (targetPageId === State.pageId || targetPageId === sameSpreadRightPageId);

    // Normalize coordinates from spread-view memory back to stored page-relative
    // coordinates before changing pageId. In spread view, right-page layers have
    // their x shifted by the left page's width.
    for (const l of groupLayers) {
      if (State.spreadView && l.pageId !== State.pageId) {
        l.x -= State.spreadSplitX;
      }
      l.pageId = targetPageId;
    }

    const movedIds = new Set(groupLayers.map(l => l.id));

    if (sameSpread) {
      // Moving within the current spread: shift x so the layer appears on the
      // correct side of the canvas and let saveActivePage persist both pages.
      for (const l of groupLayers) {
        if (targetPageId === sameSpreadRightPageId) {
          l.x += State.spreadSplitX;
        }
        await DB.saveLayer(l);
      }
      await PageManager.saveActivePage();
    } else {
      // Moving to a different unit: remove from the active layer stack and
      // update both source and target page records independently.
      for (const l of groupLayers) {
        await DB.saveLayer(l);
      }
      State.layers = State.layers.filter(l => !movedIds.has(l.id));

      // Rewrite the source page's layerOrder from the remaining layers.
      await PageManager.saveActivePage();

      // Append the moved layers to the target page's layerOrder.
      const targetPage = await DB.get('pages', targetPageId);
      if (targetPage) {
        targetPage.layerOrder = targetPage.layerOrder || [];
        for (const l of groupLayers) {
          if (!targetPage.layerOrder.includes(l.id)) targetPage.layerOrder.push(l.id);
        }
        targetPage.updatedAt = Date.now();
        await DB.put('pages', targetPage);
      }

      State.selectedIds = State.selectedIds.filter(id => !movedIds.has(id));
      State.selectedId = State.selectedIds[State.selectedIds.length - 1] || null;
      if (!State.layers.length) document.getElementById('no-layer-msg').style.display = '';
    }

    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  async flatten(layerId) {
    const layer = State.layers.find(l => l.id === layerId);
    if (!layer) return;

    // Resolve to the base layer of a mask group; can't flatten a mask layer alone.
    let baseLayer = layer;
    if (baseLayer.isMaskFor) {
      baseLayer = State.layers.find(l => l.id === baseLayer.isMaskFor);
      if (!baseLayer) return;
    }

    // Snapshot the layer record BEFORE flattening so undo can restore the
    // original (possibly live-text) content. A reference-based state snapshot
    // wouldn't help here: flatten mutates the layer instance in place.
    pushUndoWithMask(baseLayer);

    // Text and SVG layers are flattened by baking their live content into a
    // raster _originalCanvas first; after that they are ordinary pixel layers.
    if (baseLayer.isText) {
      if (!await this._bakeTextToRaster(baseLayer)) return;
    } else if (baseLayer.isSvg) {
      if (!await this._bakeSvgToRaster(baseLayer)) return;
    } else if (baseLayer.isColorSeparation || !baseLayer._originalCanvas) {
      // Only raster image/shape layers can be flattened.
      return;
    }

    let nw = baseLayer.naturalWidth;
    let nh = baseLayer.naturalHeight;
    if (!nw || !nh) return;
    // Defensive: never allocate a flatten canvas outside the browser's
    // allocation envelope (stale records could hold oversized naturals,
    // which used to surface as dead 0×0 canvases + IndexSizeError). The
    // displayed size is independent of the bitmap resolution, so only
    // the stored natural size gets corrected.
    const clipped = fitBakeDims(nw, nh);
    if (clipped.w !== nw || clipped.h !== nh) {
      baseLayer.setNaturalSize(clipped.w, clipped.h);
    }
    nw = clipped.w; nh = clipped.h;

    // The canvas allocation envelope is a hard Chromium limit too (a
    // stale record could still carry oversized naturals that used to
    // surface as dead 0×0 canvases) — clampDims is enforced by both.
    if (!isAllocatable(nw, nh)) {
      const al = clampDims(nw, nh);
      baseLayer.setNaturalSize(al.w, al.h);
      nw = al.w; nh = al.h;
    }

    // Visibility map (0 = hidden, 255 = visible).
    //
    // This runs at a *working* resolution, not at natural size: a painted
    // mask bitmap is capped near 4K on its long edge (MaskEngine), so
    // reading a mask canvas at natural size yields transparent-black pixels
    // for everything beyond it (wiping the layer), and a natural-size
    // Uint8Array is hundreds of MB on an oversized layer. Working pixels
    // are mapped back to natural space for the crop and the geometry.
    const { w: ww, h: wh } = this._flattenWorkSize(baseLayer);
    const visibility = new Uint8Array(ww * wh).fill(255);

    // Manual mask. The mask canvas *is* the working resolution when there is
    // one, so this is an exact readback.
    if (baseLayer._maskCanvas) {
      const maskData = baseLayer._maskCanvas.getContext('2d').getImageData(0, 0, ww, wh).data;
      for (let i = 0; i < visibility.length; i++) {
        visibility[i] = maskData[i * 4 + 3];
      }
    }

    // Image masks
    if (baseLayer.imageMaskIds?.length) {
      const maskLayers = baseLayer.imageMaskIds
        .map(id => State.layers.find(l => l.id === id))
        .filter(ml => ml);

      for (const maskLayer of maskLayers) {
        await ImageProcessor.processLayer(maskLayer, { forExport: true });
        if (!maskLayer._processedCanvas) continue;

        const maskMap = new OffscreenCanvas(ww, wh);
        const mCtx = maskMap.getContext('2d');
        mCtx.save();
        mCtx.setTransform(1, 0, 0, 1, 0, 0);

        // Map page coordinates into the base layer's working coordinate space.
        const cx = baseLayer.x + baseLayer.width / 2;
        const cy = baseLayer.y + baseLayer.height / 2;
        mCtx.translate(-cx, -cy);
        mCtx.rotate(-baseLayer.rotation * Math.PI / 180);
        mCtx.scale(baseLayer.flipH ? -1 : 1, baseLayer.flipV ? -1 : 1);
        mCtx.translate(baseLayer.width / 2, baseLayer.height / 2);
        mCtx.scale(ww / baseLayer.width, wh / baseLayer.height);

        // Draw the mask layer at its page position and size.
        mCtx.translate(maskLayer.x + maskLayer.width / 2, maskLayer.y + maskLayer.height / 2);
        mCtx.rotate(maskLayer.rotation * Math.PI / 180);
        mCtx.scale(maskLayer.flipH ? -1 : 1, maskLayer.flipV ? -1 : 1);
        mCtx.translate(-maskLayer.width / 2, -maskLayer.height / 2);
        mCtx.drawImage(maskLayer._processedCanvas, 0, 0, maskLayer.width, maskLayer.height);
        // If the mask layer has its own painted mask (e.g. a linked difference
        // layer), restrict the mask effect to the painted-visible area.
        if (maskLayer._maskCanvas) {
          mCtx.globalCompositeOperation = 'destination-in';
          mCtx.drawImage(maskLayer._maskCanvas, 0, 0, maskLayer.width, maskLayer.height);
        }
        mCtx.restore();

        const maskData = mCtx.getImageData(0, 0, ww, wh).data;
        for (let i = 0; i < visibility.length; i++) {
          if (maskData[i * 4 + 3] > 128) visibility[i] = 0;
        }
      }
    }

    // Apply the visibility map: hidden pixels become white. Done at working
    // resolution, then written back onto the natural-size original (which is
    // what gets cropped) so the flattened artwork really has the mask baked
    // in. At equal resolutions this is a straight putImageData — exact, as
    // before — and for a downscaled mask the re-blit is the same resampling
    // the mask itself already went through.
    const orig = new OffscreenCanvas(nw, nh);
    const oCtx = orig.getContext('2d');
    oCtx.drawImage(baseLayer._originalCanvas, 0, 0);
    const work = new OffscreenCanvas(ww, wh);
    const wCtx = work.getContext('2d');
    wCtx.drawImage(orig, 0, 0, ww, wh);
    const origData = wCtx.getImageData(0, 0, ww, wh);
    for (let i = 0; i < visibility.length; i++) {
      if (visibility[i] < 128) {
        const idx = i * 4;
        origData.data[idx] = origData.data[idx + 1] = origData.data[idx + 2] = 255;
      }
    }
    if (ww === nw && wh === nh) {
      oCtx.putImageData(origData, 0, 0);
    } else {
      wCtx.putImageData(origData, 0, 0);
      oCtx.drawImage(work, 0, 0, nw, nh);
    }

    // Compute the bounding box of visible (non-white) pixels at working
    // resolution, then round *outward* into natural pixels so a downsampled
    // box can never shave ink off the edge of the artwork.
    const wbox = this._computeBoundingBox(origData.data, ww, wh, 128);
    if (!wbox) return; // Fully transparent after flattening; leave unchanged for safety.
    const scaleX = nw / ww, scaleY = nh / wh;
    const bbox = {
      x: Math.max(0, Math.floor(wbox.x * scaleX)),
      y: Math.max(0, Math.floor(wbox.y * scaleY)),
      w: 0, h: 0,
    };
    bbox.w = Math.min(nw, Math.ceil((wbox.x + wbox.w) * scaleX)) - bbox.x;
    bbox.h = Math.min(nh, Math.ceil((wbox.y + wbox.h) * scaleY)) - bbox.y;
    if (bbox.w <= 0 || bbox.h <= 0) return;

    // Crop the original canvas to the visible bounding box.
    const cropped = new OffscreenCanvas(bbox.w, bbox.h);
    cropped.getContext('2d').drawImage(orig, bbox.x, bbox.y, bbox.w, bbox.h, 0, 0, bbox.w, bbox.h);

    // Update layer geometry so the cropped content stays in the same place on the page.
    const oldCx = baseLayer.x + baseLayer.width / 2;
    const oldCy = baseLayer.y + baseLayer.height / 2;
    const cu = bbox.x + bbox.w / 2;
    const cv = bbox.y + bbox.h / 2;
    const ddx = (cu - nw / 2) * (baseLayer.width / nw);
    const ddy = (cv - nh / 2) * (baseLayer.height / nh);
    const rad = baseLayer.rotation * Math.PI / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);
    const fh = baseLayer.flipH ? -1 : 1;
    const fv = baseLayer.flipV ? -1 : 1;
    const newPageCx = oldCx + cos * fh * ddx - sin * fv * ddy;
    const newPageCy = oldCy + sin * fh * ddx + cos * fv * ddy;

    baseLayer.naturalWidth = bbox.w;
    baseLayer.naturalHeight = bbox.h;
    baseLayer.width = bbox.w * (baseLayer.width / nw);
    baseLayer.height = bbox.h * (baseLayer.height / nh);
    baseLayer.x = newPageCx - baseLayer.width / 2;
    baseLayer.y = newPageCy - baseLayer.height / 2;

    baseLayer._originalCanvas = cropped;
    baseLayer._processedCanvas = null;
    baseLayer._maskCanvas = null;
    baseLayer._dirty = true;

    // Delete the now-baked image mask layers and clear the relationships.
    const maskIds = [...(baseLayer.imageMaskIds || [])];
    // Difference-mask color copies die with their mask layer: they only
    // exist to show the mask's color in-session and would linger as a
    // ghost layer showing already-baked content.
    for (const maskId of [...maskIds]) {
      const maskLayer = State.layers.find(l => l.id === maskId);
      for (const linkedId of (maskLayer?.linkedIds || [])) {
        const copy = State.layers.find(l => l.id === linkedId);
        if (
          copy && !copy.isMaskFor && copy.id !== baseLayer.id &&
          !(copy.imageMaskIds || []).length && !maskIds.includes(linkedId)
        ) {
          maskIds.push(linkedId);
        }
      }
    }
    baseLayer.imageMaskIds = [];
    const deletedIds = new Set();
    for (const maskId of maskIds) {
      const idx = State.layers.findIndex(l => l.id === maskId);
      if (idx !== -1) {
        State.layers[idx].isMaskFor = null;
        State.layers.splice(idx, 1);
        deletedIds.add(maskId);
        await DB.del('layers', maskId);
        await DB.del('imageBlobs', maskId);
        await DB.del('maskBlobs', maskId);
      }
    }

    // Remove deleted mask layers from any link lists.
    for (const l of State.layers) {
      const before = l.linkedIds?.length || 0;
      l.linkedIds = (l.linkedIds || []).filter(id => !deletedIds.has(id));
      if ((l.linkedIds?.length || 0) !== before) await DB.saveLayer(l);
    }

    if (deletedIds.size) {
      State.selectedIds = State.selectedIds.filter(id => !deletedIds.has(id));
      State.selectedId = State.selectedIds[State.selectedIds.length - 1] || baseLayer.id;
      State.selectedIds = State.selectedIds.length ? State.selectedIds : [baseLayer.id];
    } else {
      State.selectedId = baseLayer.id;
      State.selectedIds = [baseLayer.id];
    }

    await DB.put('imageBlobs', { layerId: baseLayer.id, blob: await cropped.convertToBlob({ type: 'image/png' }) });
    await DB.del('maskBlobs', baseLayer.id);
    await DB.saveLayer(baseLayer);
    await PageManager.saveActivePage();

    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  /**
   * Resolution at which flatten evaluates masks and finds the visible
   * bounding box. Kept in step with MaskEngine's mask cap so a layer's mask
   * bitmap can be read back exactly; flatten then maps the result back to
   * natural pixels for the crop and the geometry.
   */
  _flattenWorkSize(layer) {
    const mask = layer._maskCanvas;
    if (mask) return { w: mask.width, h: mask.height };
    const nw = layer.naturalWidth, nh = layer.naturalHeight;
    const long = Math.max(nw, nh);
    if (long <= FLATTEN_MAX_DIM) return { w: nw, h: nh };
    const s = FLATTEN_MAX_DIM / long;
    return { w: Math.max(1, Math.round(nw * s)), h: Math.max(1, Math.round(nh * s)) };
  },

  /**
   * Bake a live SVG layer's vector content into a raster _originalCanvas and
   * turn it into a standard pixel layer. Returns true on success.
   *
   * Flatten means "bake the mask in and crop to what you can see" — for a
   * vector layer that necessarily means rasterising it, so the copy keeps
   * the artwork's own proportions at the layer's natural size and loses
   * nothing else.
   */
  async _bakeSvgToRaster(layer) {
    let nw = layer.naturalWidth;
    let nh = layer.naturalHeight;
    // A layer resized past the browser's canvas envelope would otherwise
    // bake into a dead 0×0 raster whose every readback throws; clamp here
    // and keep the layer's stored natural size in step with its pixels.
    ({ w: nw, h: nh } = fitBakeDims(nw, nh));
    layer.setNaturalSize(nw, nh);
    if (!nw || !nh || !layer._svgImage) return false;

    const orig = new OffscreenCanvas(nw, nh);
    const ctx = orig.getContext('2d');
    // Composite onto white so the canvas matches how raster image layers
    // store their artwork (flatten's bbox detection relies on this).
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, nw, nh);
    ctx.drawImage(layer._svgImage, 0, 0, nw, nh);

    layer._originalCanvas = orig;
    layer._exportOriginalCanvas = null;
    layer.isSvg = false;
    layer._svgImage = null;
    layer._svgText = null;
    layer._dirty = true;
    return true;
  },

  /**
   * Bake a live text layer's rendered output into a raster _originalCanvas and
   * convert it into a standard (non-text) pixel layer. Returns true on success.
   * After this, normal flatten logic (mask baking + crop) applies unchanged.
   */
  async _bakeTextToRaster(layer) {
    let nw = layer.naturalWidth;
    let nh = layer.naturalHeight;
    // A text box resized past the browser's canvas envelope used to bake
    // into a dead 0×0 raster whose every readback/encode threw (the
    // resize-then-flatten crash); clamp raster and stored natural size.
    ({ w: nw, h: nh } = fitBakeDims(nw, nh));
    if (!nw || !nh) return false;
    layer.setNaturalSize(nw, nh);

    // Render at export quality: full pipeline (grayscale/brightness/halftone/
    // colorize) applied, transparent background.
    const proc = await ImageProcessor.processLayer(layer, { forExport: true });
    if (!proc) return false;

    // Composite onto white so the canvas matches how raster image layers
    // store their artwork (flatten's bbox detection relies on this).
    const orig = new OffscreenCanvas(nw, nh);
    const ctx = orig.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, nw, nh);
    ctx.drawImage(proc, 0, 0);

    layer._originalCanvas = orig;
    layer._exportOriginalCanvas = null;
    layer.isText = false;
    return true;
  },

  /**
   * Merge two or more selected layers into a single raster layer.
   * The layers are composited as they appear on the page, then cropped
   * to the bounding box of their combined visible content.
   */
  async merge(layerIds) {
    pushUndoState();
    const idSet = new Set(layerIds);
    const layers = State.layers.filter(l => idSet.has(l.id) && !l.isMaskFor);
    if (layers.length < 2) return;
    // Composite in stacking order (bottom first)
    layers.sort((a, b) => State.layers.indexOf(a) - State.layers.indexOf(b));

    // Union axis-aligned bounding box of the (possibly rotated) layers, in page units.
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const l of layers) {
      const angle = l.rotation * Math.PI / 180;
      const cos = Math.abs(Math.cos(angle));
      const sin = Math.abs(Math.sin(angle));
      const hw = l.width / 2, hh = l.height / 2;
      const ex = hw * cos + hh * sin;
      const ey = hw * sin + hh * cos;
      const ccx = l.x + l.width / 2, ccy = l.y + l.height / 2;
      minX = Math.min(minX, ccx - ex);
      minY = Math.min(minY, ccy - ey);
      maxX = Math.max(maxX, ccx + ex);
      maxY = Math.max(maxY, ccy + ey);
    }

    // Choose a composite resolution that preserves the sharpest source,
    // capped so the intermediate bitmap stays reasonably sized.
    let scale = Math.max(...layers.map(l => (l.naturalWidth > 0 ? l.naturalWidth / l.width : 1)));
    scale = Math.min(scale, Math.sqrt((4096 * 4096) / Math.max(1, (maxX - minX) * (maxY - minY))));
    scale = Math.max(scale, 0.05);

    // Render every layer at the resolution it will occupy in the composite
    // (its page footprint × the composite scale) so patterned content —
    // error-diffusion dither cells, Bayer/magazine/grunge dots, AM screens —
    // is rasterized at FINAL scale before merging. The composite below then
    // blits each processed canvas 1:1: the dither is applied to final-scale
    // pixels instead of scaling already-dithered pixels (the merge used to
    // process at natural resolution and resample the 1-bit pattern, which
    // visibly grew/shrank/softened the dots whenever the composite scale
    // differed from the layer's own natural density). patternScale keeps the
    // pattern's on-page size: the knobs are anchored to natural-resolution
    // pixels, so they scale with the render ratio.
    // Note: processLayer(forExport) returns the canvas without caching it.
    for (const l of layers) {
      const pixelWidth = Math.max(1, Math.round(l.width * scale));
      const pixelHeight = Math.max(1, Math.round(l.height * scale));
      const proc = await ImageProcessor.processLayer(l, {
        forExport: true,
        pixelWidth,
        pixelHeight,
        patternScale: l.naturalWidth > 0 ? pixelWidth / l.naturalWidth : 1,
      });
      if (!proc) return;
      l._processedCanvas = proc;
    }

    const bw = Math.max(1, Math.ceil((maxX - minX) * scale));
    const bh = Math.max(1, Math.ceil((maxY - minY) * scale));
    const comp = new OffscreenCanvas(bw, bh);
    const mctx = comp.getContext('2d');
    mctx.fillStyle = '#fff';
    mctx.fillRect(0, 0, bw, bh);

    for (const l of layers) {
      if (!l.visible) continue;
      mctx.save();
      mctx.translate(-minX * scale, -minY * scale);
      if (l.imageMaskIds?.length) {
        await Renderer._compositeLayerWithImageMask(mctx, l, scale, layers);
      } else {
        Renderer._applyTransform(mctx, l, scale);
        Renderer._compositeLayer(mctx, l, scale);
      }
      mctx.restore();
    }

    // Crop to the bounding box of non-white content.
    const imgData = mctx.getImageData(0, 0, bw, bh);
    const bbox = this._computeBoundingBox(imgData.data, bw, bh);
    if (!bbox) return; // nothing visible; leave layers unchanged
    const cropped = new OffscreenCanvas(bbox.w, bbox.h);
    cropped.getContext('2d').drawImage(comp, -bbox.x, -bbox.y);

    // Build the merged layer, keeping the composited content at its page position.
    const pw = bbox.w / scale, ph = bbox.h / scale;
    const centerX = minX + (bbox.x + bbox.w / 2) / scale;
    const centerY = minY + (bbox.y + bbox.h / 2) / scale;
    const mergedNames = layers.map(l => l.name).join(' + ');
    const merged = new Layer({
      name: mergedNames.length > 60 ? 'Merged (' + layers.length + ')' : mergedNames,
      x: centerX - pw / 2,
      y: centerY - ph / 2,
      width: pw,
      height: ph,
      naturalWidth: bbox.w,
      naturalHeight: bbox.h,
    });
    merged._originalCanvas = cropped;
    MaskEngine.initMask(merged);
    merged._dirty = true;

    // Insert at the stacking position of the topmost merged layer.
    const topIdx = Math.max(...layers.map(l => State.layers.indexOf(l)));

    // Remove the merged-away layers, cleaning up mask relationships and links.
    const removedIds = new Set();
    for (const l of layers) {
      const groupIds = [l.id, ...(l.imageMaskIds || [])];
      for (const gid of groupIds) {
        const gl = State.layers.find(x => x.id === gid);
        if (!gl) continue;
        if (gl.isMaskFor) {
          const base = State.layers.find(x => x.id === gl.isMaskFor);
          if (base) base.imageMaskIds = (base.imageMaskIds || []).filter(id => id !== gl.id);
        }
        removedIds.add(gid);
        State.layers.splice(State.layers.indexOf(gl), 1);
      }
    }
    for (const gid of removedIds) {
      await DB.del('layers', gid);
      await DB.del('imageBlobs', gid);
      await DB.del('maskBlobs', gid);
    }
    for (const l of State.layers) {
      const before = l.linkedIds?.length || 0;
      l.linkedIds = (l.linkedIds || []).filter(id => !removedIds.has(id));
      if ((l.linkedIds?.length || 0) !== before) await DB.saveLayer(l);
    }

    const insertIdx = Math.min(topIdx, State.layers.length);
    State.layers.splice(insertIdx, 0, merged);
    State.selectedId = merged.id;
    State.selectedIds = [merged.id];

    await DB.put('layers', merged.toRecord());
    await DB.put('imageBlobs', { layerId: merged.id, blob: await cropped.convertToBlob({ type: 'image/png' }) });
    await DB.put('maskBlobs', { layerId: merged.id, blob: await merged._maskCanvas.convertToBlob({ type: 'image/png' }) });
    await PageManager.saveActivePage();

    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  },

  /**
   * Bounding box of the visible (non-white) content in an RGBA buffer.
   *
   * "Visible" is measured per channel, not as "darker than the threshold":
   * a single saturated channel is enough to be ink. Testing the red channel
   * alone made every colour artwork (a red logo, a blue swatch, a vector
   * with a coloured shape) look like a blank canvas, which is how flatten
   * used to end up doing nothing at all on anything but near-black pixels.
   */
  _computeBoundingBox(data, w, h, threshold = 128) {
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (data[i] < threshold || data[i + 1] < threshold || data[i + 2] < threshold) {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;
    return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
  },
};
