/* ═══════════════════════════════════════════════════════════════════
   Export Engine
   ═══════════════════════════════════════════════════════════════════ */

import { State } from './state.js';
import { CANVAS_W, CANVAS_H, RISO_COLORS, DEFAULT_RISO_COLORS, inkNameForHex } from './constants.js';
import { ImageProcessor, buildGradientWeightMap, buildPatternWeightMap } from './image-processor.js';
import { DB } from './db.js';
import { Renderer } from './renderer.js';
import { appendKofiNotice, closeWindowAfterExport } from './ui.js';
import { calculateLayout, calculateBookletLayout, computeSheetPlan, newSheetCanvas, drawPageInCell, buildSingleImageSheet } from './imposition.js';
import { PageManager } from './page-manager.js';
import { computeViewUnits, computeSpreads } from './spread-manager.js';
import { isTwoToneShape } from './shape-utils.js';
import { createExportProgress, formatBytes, formatDuration } from './export-progress.js';
import { planTiles } from './tiles.js';
import { sepPlateToCanvas } from './separation-methods.js';
import { hexToRgb, rgbToHex } from '../utils/color.js';
import { fitInksToColor } from './color-layer.js';

export const ExportEngine = {
  // Page-space work (image-mask compositing, plate flattening, composite
  // blending) runs tile by tile and is stitched into the final canvas. The
  // default 2×2 grid = quadrants: the largest intermediate page-space
  // buffer is one quarter of a page instead of several whole-page buffers
  // alive at once. Per-pixel page-space compositing is position
  // independent, so tiled output is bit-identical to whole-page rendering
  // (see e2e/export-tiling.spec.js). Overridable for tests: a 1×1 grid
  // restores the untiled whole-image path.
  _renderTileGrid: { cols: 2, rows: 2 },

  // Put a context into the layer's own coordinate space: origin at its
  // top-left corner, with rotation and flips applied.
  _applyLayerTransform(ctx, layer) {
    ctx.translate(layer.x + layer.width / 2, layer.y + layer.height / 2);
    ctx.rotate(layer.rotation * Math.PI / 180);
    ctx.scale(layer.flipH ? -1 : 1, layer.flipV ? -1 : 1);
    ctx.translate(-layer.width / 2, -layer.height / 2);
  },

  // Instrumentation for the tiling invariant: the largest single
  // page-space intermediate (canvas or ImageData) allocated while
  // rendering. With the default grid this is one tile (≈ 1/4 page RGBA),
  // however many masked layers or inks a page has.
  _notePageBuffer(bytes) {
    if (bytes > (this._peakPageBufferBytes || 0)) this._peakPageBufferBytes = bytes;
  },

  _resetMemoryStats() {
    this._peakPageBufferBytes = 0;
  },

  _pageTiles(width, height) {
    return planTiles(width, height, this._renderTileGrid.cols, this._renderTileGrid.rows);
  },

  // Renders a layer's sourceCanvas (processedCanvas or weightedCanvas) into
  // a page-space OffscreenCanvas, applying both painted mask (_maskCanvas)
  // and image masks (imageMaskIds). When `tile` is given only that tile of
  // the page is rendered — the returned canvas is tile-sized and its
  // content sits at (tile.x, tile.y) in page space, so drawing it there
  // stitches tiles into an identical whole-page result.
  // `maskMemo` caches processed image-mask canvases by layer id, so tiling
  // a page across N tiles still processes each mask layer once.
  async _renderLayerToBuffer(layer, sourceCanvas, width, height, layerSet = State.layers, tile = null, maskMemo = null) {
    const tw = tile ? tile.w : width;
    const th = tile ? tile.h : height;
    const buf = new OffscreenCanvas(tw, th);
    this._notePageBuffer(tw * th * 4);
    // Readback-friendly: the composite path reads this buffer per tile,
    // and software surfaces avoid GPU texture copies for the readbacks.
    const bCtx = buf.getContext('2d', { willReadFrequently: true });
    bCtx.save();
    if (tile) bCtx.translate(-tile.x, -tile.y);
    this._applyLayerTransform(bCtx, layer);
    if (layer._maskCanvas) {
      const tmp = new OffscreenCanvas(layer.width, layer.height);
      const tCtx = tmp.getContext('2d');
      tCtx.drawImage(sourceCanvas, 0, 0, layer.width, layer.height);
      tCtx.globalCompositeOperation = 'destination-in';
      tCtx.drawImage(layer._maskCanvas, 0, 0, layer.width, layer.height);
      bCtx.drawImage(tmp, 0, 0);
    } else {
      bCtx.drawImage(sourceCanvas, 0, 0, layer.width, layer.height);
    }
    bCtx.restore();
    for (const maskId of (layer.imageMaskIds || [])) {
      const maskLayer = layerSet.find(l => l.id === maskId);
      if (!maskLayer) continue;
      let maskCanvas;
      if (maskMemo?.has(maskId)) {
        maskCanvas = maskMemo.get(maskId);
      } else {
        maskCanvas = await ImageProcessor.processLayer(maskLayer, { forExport: true });
        maskMemo?.set(maskId, maskCanvas);
      }
      if (!maskCanvas) continue;
      const maskBuf = new OffscreenCanvas(tw, th);
      this._notePageBuffer(tw * th * 4);
      const mCtx = maskBuf.getContext('2d', { willReadFrequently: true });
      mCtx.save();
      if (tile) mCtx.translate(-tile.x, -tile.y);
      mCtx.translate(maskLayer.x + maskLayer.width / 2, maskLayer.y + maskLayer.height / 2);
      mCtx.rotate(maskLayer.rotation * Math.PI / 180);
      mCtx.scale(maskLayer.flipH ? -1 : 1, maskLayer.flipV ? -1 : 1);
      mCtx.translate(-maskLayer.width / 2, -maskLayer.height / 2);
      mCtx.drawImage(maskCanvas, 0, 0, maskLayer.width, maskLayer.height);
      // If the mask layer has its own painted mask (e.g. a linked difference
      // layer), restrict the mask effect to the painted-visible area.
      if (maskLayer._maskCanvas) {
        mCtx.globalCompositeOperation = 'destination-in';
        mCtx.drawImage(maskLayer._maskCanvas, 0, 0, maskLayer.width, maskLayer.height);
      }
      mCtx.restore();
      const maskImgData = mCtx.getImageData(0, 0, tw, th);
      this._notePageBuffer(tw * th * 4);
      const md = maskImgData.data;
      for (let i = 0; i < md.length; i += 4) md[i + 3] = 255 - md[i + 3];
      mCtx.putImageData(maskImgData, 0, 0);
      bCtx.globalCompositeOperation = 'destination-in';
      bCtx.drawImage(maskBuf, 0, 0);
    }
    return buf;
  },

  // Paint one prepared layer onto a plate canvas. A page-space intermediate is
  // only built when an image mask has to be composited in page space — and
  // then tile by tile, stitched straight onto the plate, so the intermediate
  // is tile-sized rather than page-sized; an unmasked layer (or one with just
  // a painted mask) goes straight through the layer transform, so no full-page
  // copy is allocated per layer per plate.
  async _drawLayerOnPlate(ctx, layer, sourceCanvas, width, height, layerSet) {
    const imageMaskIds = layer.imageMaskIds || [];
    if (!layer._maskCanvas && !imageMaskIds.length) {
      ctx.save();
      this._applyLayerTransform(ctx, layer);
      ctx.drawImage(sourceCanvas, 0, 0, layer.width, layer.height);
      ctx.restore();
      return;
    }
    if (!imageMaskIds.length) {
      // Painted mask: isolate it in a layer-sized buffer first, so
      // destination-in cannot clear the plate outside the layer.
      const tmp = new OffscreenCanvas(layer.width, layer.height);
      const tCtx = tmp.getContext('2d');
      tCtx.drawImage(sourceCanvas, 0, 0, layer.width, layer.height);
      tCtx.globalCompositeOperation = 'destination-in';
      tCtx.drawImage(layer._maskCanvas, 0, 0, layer.width, layer.height);
      ctx.save();
      this._applyLayerTransform(ctx, layer);
      ctx.drawImage(tmp, 0, 0);
      ctx.restore();
      return;
    }
    // Image masks composite in page space: render one tile at a time and
    // stitch it onto the plate. maskMemo keeps each mask layer's processed
    // canvas across tiles (processing once per plate, as before tiling).
    const maskMemo = new Map();
    for (const tile of this._pageTiles(width, height)) {
      const buf = await this._renderLayerToBuffer(layer, sourceCanvas, width, height, layerSet, tile, maskMemo);
      ctx.drawImage(buf, tile.x, tile.y);
    }
  },

  _tileCanvas(src, layout, pageWidth, pageHeight) {
    if (layout === '1up') return src;
    let cols, rows;
    if (layout === '8up') { cols = 4; rows = 2; }
    else if (layout === '4up') { cols = 2; rows = 2; }
    else { cols = 2; rows = 1; }
    const out = new OffscreenCanvas(pageWidth * cols, pageHeight * rows);
    const ctx = out.getContext('2d');
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++)
        ctx.drawImage(src, c * pageWidth, r * pageHeight);
    return out;
  },

  _getSpreadSplitInfo() {
    if (!State.spreadView || !State.unitId) return null;
    const units = computeViewUnits(State.project.pageOrder, State.project.booklet?.binding);
    const unit = units.find(u => u.id === State.unitId);
    if (!unit || unit.type !== 'spread') return null;
    const leftPage = State.pages.find(p => p.id === unit.leftPageId);
    const rightPage = State.pages.find(p => p.id === unit.rightPageId);
    if (!leftPage || !rightPage) return null;
    return { leftPage, rightPage, leftWidth: leftPage.width, rightWidth: rightPage.width };
  },

  _splitCanvasByWidth(src, leftWidth) {
    const rightWidth = src.width - leftWidth;
    const height = src.height;
    const left = new OffscreenCanvas(leftWidth, height);
    left.getContext('2d').drawImage(src, 0, 0, leftWidth, height, 0, 0, leftWidth, height);
    const right = new OffscreenCanvas(rightWidth, height);
    right.getContext('2d').drawImage(src, leftWidth, 0, rightWidth, height, 0, 0, rightWidth, height);
    return { left, right };
  },

  /* ── Custom (mixed) palette inks ─────────────────────────────────
     The risograph prints one grayscale plate per physical ink drum: each
     layer file is black-and-white, and the machine prints it in that
     plate's ink color. A custom ink the user mixed and saved into the
     palette is not a drum — its color only exists as the subtractive mix
     of its component inks. Export therefore decomposes every layer that
     prints in a custom ink into one contribution per component ink, at
     the component's coverage (0–100% → grayscale density), so a green
     mixed from 20% yellow + 30% cyan exports a yellow plate at 20%
     density and a cyan plate at 30% density. Components shared with
     other layers (a plain cyan layer, another custom ink containing
     cyan) fold into the same cyan plate. */

  _factoryInkHexes() {
    return new Set(DEFAULT_RISO_COLORS.map(c => c.hex.toUpperCase()));
  },

  // True when the color is, within mixInks' per-ink integer rounding, one of
  // the factory inks (e.g. #000000 sits 1/255 from the Black drum #010101).
  // Such a color prints as that single ink's plate — a multi-ink "fit" for it
  // is degenerate: the extra inks only shave the last rounding unit off a
  // color one drum already produces, and splitting would drop the layer from
  // its intended near-factory plate.
  _nearFactoryInk(hex) {
    if (!hex) return false;
    const { r, g, b } = hexToRgb(hex);
    return DEFAULT_RISO_COLORS.some(c => {
      if (c.hex.toUpperCase() === '#FFFFFF') return false;
      const ir = hexToRgb(c.hex);
      return Math.abs(r - ir.r) <= 1 && Math.abs(g - ir.g) <= 1 && Math.abs(b - ir.b) <= 1;
    });
  },

  // The printable inks a custom mix can be decomposed into: the palette's
  // factory riso inks. Custom palette inks are excluded — a mix of mixes
  // must resolve all the way down to drums the machine actually has.
  _factoryPalette() {
    const factory = this._factoryInkHexes();
    return RISO_COLORS.filter(c => factory.has(c.hex.toUpperCase()));
  },

  _paletteEntry(hex) {
    if (!hex) return null;
    const up = String(hex).toUpperCase();
    return RISO_COLORS.find(c => c.hex.toUpperCase() === up) || null;
  },

  // Component entries of a custom palette ink: the recipe stored when the
  // ink was saved from the ink mixer, else an exact fit over factory inks
  // (legacy saved inks carry no recipe). Null when the hex is not a custom
  // palette ink — factory inks and off-palette colors print as their own
  // plate, unchanged.
  _customInkComponents(hex) {
    const entry = this._paletteEntry(hex);
    if (!entry) return null;
    if (this._factoryInkHexes().has(entry.hex.toUpperCase())) return null;
    // A legacy saved ink that is really one factory ink (within rounding)
    // keeps its own plate instead of a degenerate multi-ink split.
    if (this._nearFactoryInk(entry.hex)) return null;

    const recipe = entry.inks && typeof entry.inks === 'object' ? entry.inks : null;
    if (recipe) {
      const entries = this._recipeEntries(recipe);
      if (entries.length) return entries;
    }

    let fit;
    try {
      fit = fitInksToColor(hex, this._factoryPalette());
    } catch (_) {
      return null;
    }
    if (!fit || (fit.hex || '').toUpperCase() !== String(hex).toUpperCase()) return null;
    const entries = this._recipeEntries(fit.inks);
    return entries.length ? entries : null;
  },

  // Normalize a { inkHex: 0-100 } recipe into [{ hex, coverage }] entries,
  // dropping white (paper is not an ink) and zero-coverage components.
  _recipeEntries(recipe) {
    const entries = [];
    for (const [inkHex, amount] of Object.entries(recipe || {})) {
      const coverage = Math.max(0, Math.min(100, Number(amount) || 0)) / 100;
      if (coverage > 0 && inkHex && inkHex.toUpperCase() !== '#FFFFFF') {
        entries.push({ hex: inkHex, coverage });
      }
    }
    return entries;
  },

  // Expand raw ink entries, resolving custom palette inks (recursively,
  // cycle-safe) into their printable component inks scaled by the entry's
  // coverage, and folding repeated inks the way stacked prints compound
  // their coverage (1 - (1-a)(1-b)).
  _resolveInkEntries(entries, seen = new Set()) {
    const out = [];
    for (const { hex, coverage } of entries) {
      const up = String(hex).toUpperCase();
      const components = seen.has(up) ? null : this._customInkComponents(hex);
      if (!components) {
        out.push({ hex, coverage });
        continue;
      }
      seen.add(up);
      const scaled = components.map(c => ({ hex: c.hex, coverage: c.coverage * coverage }));
      out.push(...this._resolveInkEntries(scaled, seen));
      seen.delete(up);
    }
    return this._foldInkEntries(out);
  },

  // Expand one color into its printable plate entries: itself at full
  // coverage for factory / off-palette colors, its components for a
  // custom palette ink.
  _expandInk(hex) {
    return this._resolveInkEntries([{ hex, coverage: 1 }]);
  },

  // Merge entries for the same ink: two prints of one ink compound like
  // alpha compositing on the shared plate, not additively.
  _foldInkEntries(entries) {
    const order = [];
    const byHex = new Map();
    for (const { hex, coverage } of entries) {
      const up = String(hex).toUpperCase();
      if (!byHex.has(up)) {
        byHex.set(up, { hex, coverage });
        order.push(up);
        continue;
      }
      const prev = byHex.get(up);
      prev.coverage = 1 - (1 - prev.coverage) * (1 - coverage);
    }
    return order.map(up => byHex.get(up));
  },

  _scaleCanvasAlpha(canvas, coverage) {
    if (coverage >= 1) return canvas;
    const scaled = new OffscreenCanvas(canvas.width, canvas.height);
    const ctx = scaled.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0);
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i + 3] = Math.round(d[i + 3] * coverage);
    }
    ctx.putImageData(imgData, 0, 0);
    return scaled;
  },

  _mixedInkEntries(l) {
    if (!l) return null;
    const inks = l.mixedInks;
    if (inks && typeof inks === 'object') {
      const entries = this._recipeEntries(inks);
      if (entries.length) return this._resolveInkEntries(entries);
    }

    // A solid layer colored with a saved custom ink prints as its
    // component inks — the riso has no drum for the mixed color itself.
    // Resolve recursively: a recipe component that is itself a custom ink
    // decomposes further, and repeated inks fold their coverages.
    const mode = l.colorMode || 'solid';
    if (mode === 'solid') {
      const custom = this._customInkComponents(l.color);
      if (custom) return this._resolveInkEntries(custom);
    }

    // Fallback: a solid layer whose color is exactly reproducible as a
    // multi-ink subtractive mix (no explicit recipe stored) is exported as its
    // component ink plates at the fitted coverage.
    return this._fittedBlendedInkEntries(l);
  },

  _fittedBlendedInkEntries(l) {
    if (!l || l.isColorSeparation || isTwoToneShape(l) || l.isText) return null;
    const mode = l.colorMode || 'solid';
    if (mode !== 'solid') return null;
    const hex = l.color;
    if (!hex || hex.toUpperCase() === '#FFFFFF') return null;
    // Skip exact factory single-ink colors (common fast path). Custom
    // palette inks never reach here — _mixedInkEntries decomposes them.
    if (this._factoryInkHexes().has(hex.toUpperCase())) return null;
    // Same for colors within rounding of a factory ink (#000000 → Black):
    // their multi-ink "fits" are degenerate and would drop the plate.
    if (this._nearFactoryInk(hex)) return null;
    let fit;
    try {
      // Fit against factory inks only: every fitted component must be a
      // drum the risograph actually has.
      fit = fitInksToColor(hex, this._factoryPalette());
    } catch (_) {
      return null;
    }
    if (!fit || !fit.inks) return null;
    const entries = [];
    for (const [inkHex, amount] of Object.entries(fit.inks)) {
      const coverage = Math.max(0, Math.min(100, Number(amount) || 0)) / 100;
      if (coverage > 0 && inkHex && inkHex.toUpperCase() !== '#FFFFFF') {
        entries.push({ hex: inkHex, coverage });
      }
    }
    if (entries.length < 2) return null;

    // Only split when the fitted mix reproduces the layer color exactly.
    // Arbitrary layer colors can be near a multi-ink fit without being a true
    // mixed ink; exporting those as their own plate preserves the intended color.
    const target = hex.toUpperCase();
    const achieved = (fit.hex || '').toUpperCase();
    if (target !== achieved) return null;
    return entries;
  },

  _buildPlateMap(visibleLayers) {
    const plateMap = new Map();
    const ensurePlate = hex => {
      if (!plateMap.has(hex)) plateMap.set(hex, { solidLayers: [], gradContributions: [], separationLayers: [], shapeParts: [], mixedInkContributions: [] });
      return plateMap.get(hex);
    };
    for (const l of visibleLayers) {
      if (l.isColorSeparation) {
        for (const colorHex of l.separationColors) {
          ensurePlate(colorHex).separationLayers.push({ layer: l, color: colorHex });
        }
      } else if (isTwoToneShape(l)) {
        // Two-tone shapes split across their own color plates: the body prints
        // with the fill ink, the border ring with the border ink. A custom
        // ink part splits further into its component inks' plates.
        if (l.shapeHasFill && l.shapeFillColor) {
          for (const { hex, coverage } of this._expandInk(l.shapeFillColor)) {
            ensurePlate(hex).shapeParts.push({ layer: l, part: 'fill', coverage });
          }
        }
        if (l.shapeHasStroke && l.shapeStrokeColor) {
          for (const { hex, coverage } of this._expandInk(l.shapeStrokeColor)) {
            ensurePlate(hex).shapeParts.push({ layer: l, part: 'stroke', coverage });
          }
        }
      } else if (l.colorMode === 'gradient' && l.gradient?.stops?.length >= 2) {
        l.gradient.stops.forEach((stop, idx) => {
          for (const { hex, coverage } of this._expandInk(stop.color)) {
            ensurePlate(hex).gradContributions.push({ layer: l, stopIdx: idx, coverageScale: coverage });
          }
        });
      } else if (l.colorMode === 'pattern' && l.pattern) {
        for (const { hex, coverage } of this._expandInk(l.pattern.color1)) {
          ensurePlate(hex).gradContributions.push({ layer: l, stopIdx: 0, coverageScale: coverage });
        }
        for (const { hex, coverage } of this._expandInk(l.pattern.color2)) {
          ensurePlate(hex).gradContributions.push({ layer: l, stopIdx: 1, coverageScale: coverage });
        }
      } else {
        const mixed = this._mixedInkEntries(l);
        if (mixed) {
          for (const { hex, coverage } of mixed) {
            ensurePlate(hex).mixedInkContributions.push({ layer: l, coverage });
          }
        } else {
          ensurePlate(l.color).solidLayers.push(l);
        }
      }
    }
    return plateMap;
  },

  // Renders one color plate for a given layer set and dimensions.
  // Returns { canvas, blank }: an OffscreenCanvas (greyscale ink on white)
  // plus whether the plate came out entirely empty — no layer contributed a
  // single inked pixel (an empty text layer, a missing or fully transparent
  // image, a separation with no plate store…). Exporters skip blank plates
  // instead of saving empty files.
  // `progress`, when given, is awaited with a stage string before every
  // contribution: "rendering layer 3 of 7 · grunge.png".
  async _renderPlate(color, plate, width, height, layerSet, progress = null) {
    const ec = new OffscreenCanvas(width, height);
    // The flatten pass now reads the plate back tile by tile, so ask for
    // a readback-friendly surface.
    const ctx = ec.getContext('2d', { willReadFrequently: true });

    const totalSteps =
      plate.solidLayers.length +
      (plate.shapeParts || []).length +
      (plate.separationLayers || []).length +
      (plate.mixedInkContributions || []).length +
      plate.gradContributions.length;
    let step = 0;
    const tick = async layer => {
      step += 1;
      if (progress) await progress(`rendering layer ${step} of ${totalSteps} · ${layer?.name || 'layer'}`);
    };

    // Solid layers
    for (const layer of plate.solidLayers) {
      // A hydrated layer starts with both bitmaps null (Layer.fromRecord);
      // SVG layers keep it that way — their source is _svgImage, which
      // processLayer renders happily. Require a real source, not a cached
      // bitmap, or hydrated SVG layers silently vanish from every plate.
      if (!layer._processedCanvas && !layer._originalCanvas &&
          !(layer.isSvg && layer._svgImage) && !layer.isText) continue;
      await tick(layer);
      const sourceCanvas = await ImageProcessor.processLayer(layer, { forExport: true });
      if (!sourceCanvas) continue;
      await this._drawLayerOnPlate(ctx, layer, sourceCanvas, width, height, layerSet);
    }

    // Mixed-ink layers: render each constituent ink as its own plate
    // contribution at the specified coverage (grayscale density).
    for (const { layer, coverage } of (plate.mixedInkContributions || [])) {
      // A hydrated layer starts with both bitmaps null (Layer.fromRecord);
      // SVG layers keep it that way — their source is _svgImage, which
      // processLayer renders happily. Require a real source, not a cached
      // bitmap, or hydrated SVG layers silently vanish from every plate.
      if (!layer._processedCanvas && !layer._originalCanvas &&
          !(layer.isSvg && layer._svgImage) && !layer.isText) continue;
      await tick(layer);
      const sourceCanvas = await ImageProcessor.processLayer(layer, { forExport: true, colorOverride: color });
      if (!sourceCanvas) continue;
      await this._drawLayerOnPlate(ctx, layer, this._scaleCanvasAlpha(sourceCanvas, coverage), width, height, layerSet);
    }

    // Two-tone shape contributions: each part is processed through the same
    // render chain as the screen (per-ink colorized canvas), so plates match
    // exactly what you see. Only alpha matters after _renderLayerToBuffer;
    // a custom-ink part scales it to its component coverage.
    for (const { layer, part, coverage = 1 } of (plate.shapeParts || [])) {
      await tick(layer);
      const sourceCanvas = ImageProcessor.processShapePart(layer, part, layer.naturalWidth, layer.naturalHeight);
      if (!sourceCanvas) continue;
      await this._drawLayerOnPlate(ctx, layer, this._scaleCanvasAlpha(sourceCanvas, coverage), width, height, layerSet);
    }

    // Color separation layer contributions
    for (const { layer, color: plateColor } of (plate.separationLayers || [])) {
      await tick(layer);
      const plateStore = layer.separationPlates.get(plateColor);
      if (!plateStore) continue;
      // Plates are stored grayscale; materialize just this ink's canvas.
      const plateCanvas = sepPlateToCanvas(plateStore);
      const scaled = new OffscreenCanvas(layer.width, layer.height);
      const sCtx = scaled.getContext('2d', { willReadFrequently: true });
      sCtx.drawImage(plateCanvas, 0, 0, layer.width, layer.height);
      let px = sCtx.getImageData(0, 0, layer.width, layer.height);
      const colorIdx = layer.separationColors?.indexOf(plateColor) ?? -1;
      // Shared Spectrolite-style plate styling (grayscale alpha, AM screen,
      // error-diffusion dithering, or legacy Bayer/magazine/grunge).
      px = ImageProcessor._styleSepPlate(px, layer, plateColor, colorIdx, layer.width, layer.height);
      sCtx.putImageData(px, 0, 0);
      await this._drawLayerOnPlate(ctx, layer, scaled, width, height, layerSet);
    }

    // Gradient / pattern / blended-ink layer contributions (weighted by
    // color dominance or by a fixed ink-mix coverage).
    for (const contrib of plate.gradContributions) {
      const { layer, stopIdx, weight } = contrib;
      // A hydrated layer starts with both bitmaps null (Layer.fromRecord);
      // SVG layers keep it that way — their source is _svgImage, which
      // processLayer renders happily. Require a real source, not a cached
      // bitmap, or hydrated SVG layers silently vanish from every plate.
      if (!layer._processedCanvas && !layer._originalCanvas &&
          !(layer.isSvg && layer._svgImage) && !layer.isText) continue;
      await tick(layer);
      const sourceCanvas = await ImageProcessor.processLayer(layer, { forExport: true });
      if (!sourceCanvas) continue;
      const nw = layer.naturalWidth, nh = layer.naturalHeight;
      let weightMap = null;
      if (typeof weight === 'number') {
        weightMap = new Float32Array(nw * nh);
        weightMap.fill(weight);
      } else if (layer.colorMode === 'pattern' && layer.pattern) {
        weightMap = buildPatternWeightMap(nw, nh, layer.pattern, stopIdx);
      } else {
        weightMap = buildGradientWeightMap(nw, nh, layer.gradient, stopIdx);
      }
      const weightedCanvas = new OffscreenCanvas(nw, nh);
      const wCtx = weightedCanvas.getContext('2d', { willReadFrequently: true });
      wCtx.drawImage(sourceCanvas, 0, 0);
      const imgData = wCtx.getImageData(0, 0, nw, nh);
      const d = imgData.data;
      // A custom-ink component contributes at its own density on top of
      // the stop's dominance weight.
      const scale = contrib.coverageScale ?? 1;
      for (let i = 0; i < nw * nh; i++) {
        d[i*4 + 3] = Math.round(d[i*4 + 3] * weightMap[i] * scale);
      }
      wCtx.putImageData(imgData, 0, 0);
      await this._drawLayerOnPlate(ctx, layer, weightedCanvas, width, height, layerSet);
    }

    // Remap to greyscale ink on white — one tile at a time, so the
    // readback buffer is tile-sized instead of page-sized. The same pass
    // notices whether any pixel ever held ink (non-zero alpha before the
    // remap), which costs no extra readback: a plate that never saw ink is
    // blank and the exporters skip it.
    if (progress) await progress(`flattening ${color} ink on white…`);
    let inkSeen = false;
    for (const tile of this._pageTiles(width, height)) {
      const imgData = ctx.getImageData(tile.x, tile.y, tile.w, tile.h);
      this._notePageBuffer(tile.w * tile.h * 4);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i+3] !== 0) inkSeen = true;
        const grey = 255 - d[i+3];
        d[i] = grey; d[i+1] = grey; d[i+2] = grey; d[i+3] = 255;
      }
      ctx.putImageData(imgData, tile.x, tile.y);
    }
    return { canvas: ec, blank: !inkSeen };
  },

  // Exports a single layer set (one page) and returns a Map color -> plate canvas.
  // This renders EVERY enumerated plate, blank or not: it is the "look at all
  // the plates" API (tests, harnesses). Deciding which plates are worth a file
  // is the exporters' job.
  async exportLayers(layers, width, height) {
    this._resetMemoryStats();
    const visibleLayers = layers.filter(l => l.visible && !l.isMaskFor);
    if (!visibleLayers.length) return new Map();

    const plateMap = this._buildPlateMap(visibleLayers);
    const result = new Map();
    for (const [color, plate] of plateMap.entries()) {
      if (color === '#FFFFFF') continue;
      const { canvas } = await this._renderPlate(color, plate, width, height, layers);
      result.set(color, canvas);
    }
    return result;
  },

  // ── Streaming primitives ───────────────────────────────────────
  // The exporters walk ONE page and ONE ink at a time: each step decides
  // what to render from layer RECORDS, hydrates only that ink's layers, draws
  // the finished plate onto the sheet and lets it go. Peak memory is one
  // sheet plus one page plate, no matter how many pages or inks the book has.

  // Report the export's current sub-step. The progress widget shows it on its
  // own stage line under the label; a plain element (the composite dialog)
  // gets it as its text, exactly as before. The yield lets the browser paint
  // the update before the next chunk of work starts.
  async _stage(prog, text) {
    if (!prog) return;
    if (typeof prog.stage === 'function') prog.stage(text);
    else prog.textContent = text;
    await new Promise(r => setTimeout(r, 0));
  },

  // Drop the bitmaps a hydration pass decoded. The layer objects are thrown
  // away right after, so this only exists to stop the backing stores from
  // pinning memory until the next GC.
  _releaseLayers(layers) {
    for (const l of layers) {
      l._originalCanvas = null;
      l._exportOriginalCanvas = null;
      l._processedCanvas = null;
      l._maskCanvas = null;
      l._svgImage = null;
      l.separationPlates?.clear();
    }
  },

  // Reader page index → the printer spread half it belongs to.
  _spreadIndexOfPages(pageOrder, spreads) {
    const spreadOfPage = new Map();
    spreads.forEach((sp, i) => {
      const li = sp.leftPageId ? pageOrder.indexOf(sp.leftPageId) : -1;
      const ri = sp.rightPageId ? pageOrder.indexOf(sp.rightPageId) : -1;
      if (li !== -1) spreadOfPage.set(li, { index: i, role: 'left' });
      if (ri !== -1) spreadOfPage.set(ri, { index: i, role: 'right' });
    });
    return spreadOfPage;
  },

  // Work out how one reader page has to be rendered for a single pass:
  // alone (content cropped at its own edges) or as one half of a reader
  // spread, where layers crossing the fold are composited across both pages
  // and the result cropped back to this page's half. Returns null when the
  // page has no layer records at all.
  // Reads layer records only — no bitmap is decoded to make this decision.
  async _resolveInkTarget(pageOrder, pageIndex, spreads, spreadOfPage, readerSpreadIds) {
    const pid = pageOrder[pageIndex];
    if (!pid) return null;
    const spInfo = spreadOfPage.get(pageIndex);
    if (!spInfo) {
      const page = await DB.get('pages', pid);
      const recs = await PageManager.loadPageLayerRecords(pid);
      if (!page || !recs.length) return null;
      return { recs, width: page.width, height: page.height, xOffsets: null, src: null };
    }

    const spread = spreads[spInfo.index];
    const leftPage = spread.leftPageId ? await DB.get('pages', spread.leftPageId) : null;
    const rightPage = spread.rightPageId ? await DB.get('pages', spread.rightPageId) : null;
    if (!leftPage && !rightPage) return null;
    const leftWidth = leftPage?.width || 0;
    const pageHeight = Math.max(leftPage?.height || 0, rightPage?.height || 0);

    const leftRecs = leftPage ? await PageManager.loadPageLayerRecords(leftPage.id) : [];
    const rightRecs = rightPage ? await PageManager.loadPageLayerRecords(rightPage.id) : [];
    const isLeft = spInfo.role === 'left';
    const sidePage = isLeft ? leftPage : rightPage;
    if (!sidePage) return null;

    const spanning = readerSpreadIds.has(spread.id)
      && this._hasSpanningLayers(leftRecs, rightRecs, leftWidth);

    if (!spanning) {
      const recs = isLeft ? leftRecs : rightRecs;
      if (!recs.length) return null;
      return { recs, width: sidePage.width, height: pageHeight, xOffsets: null, src: null };
    }

    // Spanning: both pages share one canvas, the right page shifted across the
    // fold, and this page's half is cropped out of it when drawing.
    const recs = [...leftRecs, ...rightRecs];
    if (!recs.length) return null;
    const xOffsets = new Map();
    if (rightPage) for (const r of rightRecs) xOffsets.set(r.id, leftWidth);
    return {
      recs,
      width: leftWidth + (rightPage?.width || 0),
      height: pageHeight,
      xOffsets,
      src: {
        x: isLeft ? 0 : leftWidth,
        y: 0,
        w: isLeft ? leftWidth : (rightPage?.width || 0),
        h: pageHeight,
      },
    };
  },

  // Hydrate exactly the layers one plate draws (plus any image-mask layers
  // they reference), and point the plate at the hydrated objects.
  async _hydratePlate(recs, plate, progress = null) {
    const byId = new Map(recs.map(r => [r.id, r]));
    const wanted = [];
    const seen = new Set();
    const want = rec => {
      if (!rec || seen.has(rec.id)) return;
      seen.add(rec.id);
      wanted.push(rec);
    };
    for (const l of plate.solidLayers) want(l);
    for (const { layer } of (plate.mixedInkContributions || [])) want(layer);
    for (const { layer } of plate.shapeParts) want(layer);
    for (const { layer } of plate.separationLayers) want(layer);
    for (const { layer } of plate.gradContributions) want(layer);
    for (const rec of [...wanted]) {
      for (const maskId of (rec.imageMaskIds || [])) want(byId.get(maskId));
    }

    if (progress) await progress(`loading ${wanted.length} layer${wanted.length === 1 ? '' : 's'}…`);

    const byHydratedId = new Map();
    for (const rec of wanted) {
      const layer = await PageManager.hydrateLayer(rec);
      if (layer) byHydratedId.set(rec.id, layer);
    }
    // Swap each plate entry from its layer record to the hydrated layer.
    const live = rec => byHydratedId.get(rec?.id);
    return {
      layers: [...byHydratedId.values()],
      plate: {
        solidLayers: plate.solidLayers.map(live).filter(Boolean),
        mixedInkContributions: (plate.mixedInkContributions || []).map(p => ({ layer: live(p.layer), coverage: p.coverage })).filter(p => p.layer),
        shapeParts: plate.shapeParts.map(p => ({ layer: live(p.layer), part: p.part, coverage: p.coverage })).filter(p => p.layer),
        separationLayers: plate.separationLayers.map(p => ({ layer: live(p.layer), color: p.color })).filter(p => p.layer),
        gradContributions: plate.gradContributions
          .map(p => ({ layer: live(p.layer), stopIdx: p.stopIdx, weight: p.weight, coverageScale: p.coverageScale }))
          .filter(p => p.layer),
      },
    };
  },

  // Render one ink for the layer records of one page (or of one reader
  // spread). Returns { canvas, blank }, or null when this page has no layer
  // contributing to this ink at all — nothing is decoded in that case. Every
  // bitmap the pass touched is released before returning.
  async _renderInkPlate(target, color, progress = null) {
    const visible = target.recs.filter(r => r.visible && !r.isMaskFor);
    if (!visible.length) return null;
    const plate = this._buildPlateMap(visible).get(color);
    if (!plate) return null;

    const { layers, plate: livePlate } = await this._hydratePlate(target.recs, plate, progress);
    try {
      if (target.xOffsets) {
        for (const l of layers) {
          const dx = target.xOffsets.get(l.id) || 0;
          if (dx) l.x += dx;
        }
      }
      return await this._renderPlate(color, livePlate, target.width, target.height, layers, progress);
    } finally {
      this._releaseLayers(layers);
    }
  },

  // One plate for one resolved target and one ink, ready to draw into a sheet
  // cell. Returns { canvas, src } or null. Null also covers plates that
  // rendered blank — a plate with no inked pixel carries no image information,
  // so the caller skips it exactly like a page with no contribution in this
  // ink. Only the returned canvas is alive: the caller draws it and drops it
  // before asking for the next one.
  async _renderInkForTarget(target, color, progress = null) {
    if (!target) return null;
    const plate = await this._renderInkPlate(target, color, progress);
    if (!plate || plate.blank) return null;
    this._plateHeld();
    return { canvas: plate.canvas, src: target.src };
  },

  // Same, for callers that have not resolved the target yet. The exporters
  // resolve once per sheet side and reuse the target across inks.
  async _renderInkForPage(pageOrder, pageIndex, color, spreads, spreadOfPage, readerSpreadIds, progress = null) {
    const target = await this._resolveInkTarget(pageOrder, pageIndex, spreads, spreadOfPage, readerSpreadIds);
    return this._renderInkForTarget(target, color, progress);
  },

  // Resolve every cell a sheet side needs, once. Targets are layer RECORDS
  // only — no bitmaps — so the whole side costs nothing to keep around while
  // each ink is rendered in turn.
  async _resolveSideTargets(side, pageOrder, spreads, spreadOfPage, readerSpreadIds, prog = null) {
    const targets = [];
    for (const cell of side.cells) {
      const pageIndex = cell.pageIndex;
      if (pageIndex === null || pageIndex === undefined) continue;
      await this._stage(prog, `reading page ${pageIndex + 1} of ${pageOrder.length}…`);
      const target = await this._resolveInkTarget(pageOrder, pageIndex, spreads, spreadOfPage, readerSpreadIds);
      if (target) targets.push({ cell, pageIndex, target });
    }
    return targets;
  },

  // Same walk, but blending every ink into one full-colour composite.
  async _renderCompositeForPage(pageOrder, pageIndex, spreads, spreadOfPage, readerSpreadIds, prog = null) {
    const target = await this._resolveInkTarget(pageOrder, pageIndex, spreads, spreadOfPage, readerSpreadIds);
    return this._renderCompositeForTarget(target, pageIndex, prog);
  },

  async _renderCompositeForTarget(target, pageIndex, prog = null) {
    if (!target) return null;
    const layers = [];
    for (const rec of target.recs) {
      const layer = await PageManager.hydrateLayer(rec);
      if (!layer) continue;
      const dx = target.xOffsets?.get(rec.id) || 0;
      if (dx) layer.x += dx;
      layers.push(layer);
    }
    try {
      if (!layers.length) return null;
      const canvas = await this._renderComposite(layers, target.width, target.height, prog, `Page ${pageIndex + 1}`);
      this._plateHeld();
      return { canvas, src: target.src };
    } finally {
      this._releaseLayers(layers);
    }
  },

  // Instrumentation for the streaming invariant: plates alive at once. The
  // exporters must never exceed 1 — a larger value means a plate is being
  // held across pages instead of being drawn and released.
  _plateHeld() {
    this._livePlates = (this._livePlates || 0) + 1;
    this._peakLivePlates = Math.max(this._peakLivePlates || 0, this._livePlates);
  },

  _plateDrawn() {
    this._livePlates = Math.max(0, (this._livePlates || 0) - 1);
  },

  async export() {
    const progEl = document.getElementById('export-progress');
    const prog = createExportProgress(progEl);
    const btn = document.getElementById('btn-export-go');
    this._cancelRequested = false;
    this._resetMemoryStats();
    try {
      const projectSlug = document.getElementById('status-project').textContent
        .toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
      const layout = document.querySelector('input[name="export-layout"]:checked')?.value || '1up';
      const binding = document.querySelector('input[name="export-binding"]:checked')?.value || 'saddle-stitch';
      const bookletLayout = document.querySelector('input[name="export-booklet-layout"]:checked')?.value || 'folio';
      const targetSheetSize = document.getElementById('export-target-size')?.value || 'letter';
      const customW = parseFloat(document.getElementById('export-custom-width')?.value || '0') * 600;
      const customH = parseFloat(document.getElementById('export-custom-height')?.value || '0') * 600;

      if (State.project) {
        State.project.booklet = { ...(State.project.booklet || {}), targetSheetSize };
        await DB.put('projects', State.project);
      }

      if (State.pages.length > 1) {
        await this.exportBooklet({
          prog,
          projectSlug,
          layout,
          binding,
          bookletLayout,
          targetSheetSize,
          customTargetW: customW,
          customTargetH: customH,
        });
        return;
      }

      const visibleLayers = State.layers.filter(l => l.visible && !l.isMaskFor);
      const plateMap = this._buildPlateMap(visibleLayers);
      // Stream one ink at a time: render the plate, download it, release it.
      // Only the current plate canvas is ever held in memory.
      const colors = [...plateMap.keys()].filter(c => c !== '#FFFFFF');
      const spreadInfo = this._getSpreadSplitInfo();
      // Single-image exports adjust to the target paper like booklet exports:
      // the layout radios choose copies per sheet, imposed by buildSingleImageSheet.
      const copies = { '1up': 1, '2up': 2, '4up': 4, '8up': 8 }[layout] || 1;
      const singleImageOptions = {
        copies,
        targetSheetSize,
        customTargetW: customW,
        customTargetH: customH,
      };

      const startedAt = performance.now();
      // One progress unit per downloadable file — a spread view splits every
      // ink into a left and a right sheet. Blank plates (inks that render with
      // no inked pixel at all) are skipped, so the total is an upper bound and
      // shrinks as blanks are found.
      const filesPerPlate = spreadInfo ? 2 : 1;
      let totalFiles = colors.length * filesPerPlate;
      prog.begin(totalFiles);
      let bytes = 0;
      let files = 0;
      let skippedPlates = 0;

      for (let ci = 0; ci < colors.length; ci++) {
        const color = colors[ci];
        const colorName = inkNameForHex(color);
        const plate = plateMap.get(color);
        const stageFor = text => this._stage(prog, `${colorName} — ${text}`);
        const layerCount = plate
          ? plate.solidLayers.length + plate.shapeParts.length + plate.separationLayers.length + plate.gradContributions.length
          : 0;

        prog.textContent = `Plate ${files + 1} of ${totalFiles} · ${colorName} ink`;
        await stageFor(`rendering ${layerCount} layer${layerCount === 1 ? '' : 's'}…`);

        const { canvas, blank } = await this._renderPlate(color, plate, CANVAS_W, CANVAS_H, State.layers, stageFor);

        if (blank) {
          // No layer printed anything in this ink — no file for it, and the
          // progress total shrinks to match the real file count.
          skippedPlates += 1;
          totalFiles -= filesPerPlate;
          prog.trim(filesPerPlate);
          await stageFor('nothing printed in this ink — plate skipped');
          continue;
        }

        const download = async (sideCanvas, name) => {
          await stageFor(`encoding ${name}…`);
          const blob = await sideCanvas.convertToBlob({ type: 'image/png' });
          bytes += blob.size;
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = name;
          await stageFor(`saving ${name}…`);
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 5000);
          await new Promise(r => setTimeout(r, 400));
          files += 1;
          prog.advance(1, { bytes: blob.size });
          if (files < totalFiles) prog.textContent = `Plate ${files + 1} of ${totalFiles} · ${colorName} ink`;
        };

        const colorSlug = colorName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
        const layoutSuffix = layout !== '1up' ? `-${layout}` : '';

        if (spreadInfo) {
          const { left, right } = this._splitCanvasByWidth(canvas, spreadInfo.leftWidth);
          const leftSlug = spreadInfo.leftPage.name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
          const rightSlug = spreadInfo.rightPage.name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
          await stageFor('splitting spread…');
          await download(buildSingleImageSheet(left, singleImageOptions), `${projectSlug}-${leftSlug}-${colorSlug}${layoutSuffix}.png`);
          await download(buildSingleImageSheet(right, singleImageOptions), `${projectSlug}-${rightSlug}-${colorSlug}${layoutSuffix}.png`);
        } else {
          await stageFor(`imposing ${copies}-up sheet…`);
          await download(buildSingleImageSheet(canvas, singleImageOptions), `${projectSlug}-${colorSlug}${layoutSuffix}.png`);
        }
      }

      for (const l of State.layers) { l._dirty = true; }
      Renderer.schedule();

      const skippedNote = skippedPlates ? ` · ${skippedPlates} blank skipped` : '';
      prog.finish(`Done! ${files} plate${files === 1 ? '' : 's'} exported${skippedNote} · ${formatBytes(bytes)} · ${formatDuration(performance.now() - startedAt)}`);
      appendKofiNotice(progEl);
      closeWindowAfterExport();
    } catch (err) {
      console.error('Export failed:', err);
      prog?.fail(`Export failed: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  },

  // True when a layer crosses the fold of a genuine reader spread: a left-page
  // layer extending past its right edge, or a right-page layer (already
  // normalised to right-page coords) extending past its left edge.
  _hasSpanningLayers(leftLayers, rightLayers, leftWidth) {
    for (const l of leftLayers) {
      if (l.x + l.width > leftWidth + 1) return true;
    }
    for (const l of rightLayers) {
      if (l.x < -1) return true;
    }
    return false;
  },

  // The set of printer-spread ids that are also genuine reader spreads (cover +
  // centre for saddle-stitch). Only these may let a layer span the fold; every
  // other printer-spread pairing is two unrelated single pages whose content
  // must be cropped at each page edge.
  _genuineReaderSpreadIds(pageOrder) {
    return new Set(
      computeViewUnits(pageOrder, State.project.booklet?.binding)
        .filter(u => u.type === 'spread')
        .map(u => u.id)
    );
  },

  // Build per-color page plates in reader order for a saddle-stitch booklet.
  // Returns Map<colorHex, Array(pageOrder.length) of canvas|null>. Missing
  // pages stay null so buildSheets renders them as blank white sheets. Kept
  // for the e2e harness, which needs every plate in memory at once; the real
  // exporters never call it and stream one plate at a time instead.
  async _buildBookletPagePlates(pageOrder, prog = null) {
    this._resetMemoryStats();
    const spreads = computeSpreads(pageOrder, 'saddle-stitch');
    const readerSpreadIds = this._genuineReaderSpreadIds(pageOrder);
    const spreadOfPage = this._spreadIndexOfPages(pageOrder, spreads);
    const colorPages = new Map();

    const ensurePagePlate = color => {
      if (!colorPages.has(color)) {
        colorPages.set(color, Array(pageOrder.length).fill(null));
      }
      return colorPages.get(color);
    };

    for (let pi = 0; pi < pageOrder.length; pi++) {
      if (prog) {
        prog.textContent = `Loading page ${pi + 1} / ${pageOrder.length}…`;
        await new Promise(r => setTimeout(r, 0));
      }
      const target = await this._resolveInkTarget(pageOrder, pi, spreads, spreadOfPage, readerSpreadIds);
      if (!target) continue;
      for (const color of this._inkColorsOf(target.recs)) {
        const plate = await this._renderInkPlate(target, color);
        if (plate && !plate.blank) ensurePagePlate(color)[pi] = plate.canvas;
      }
    }

    return colorPages;
  },

  // Every ink the given layer records print in, white excluded, in
  // first-seen order. Same derivation as _buildPlateMap, without decoding.
  _inkColorsOf(recs) {
    const seen = new Set();
    const out = [];
    for (const rec of recs) {
      if (!rec.visible || rec.isMaskFor) continue;
      for (const c of this._plateColorsOfRecord(rec)) {
        if (!c || c === '#FFFFFF' || seen.has(c)) continue;
        seen.add(c);
        out.push(c);
      }
    }
    return out;
  },

  async exportBooklet({ prog, projectSlug, layout, binding, bookletLayout, targetSheetSize, customTargetW, customTargetH }) {
    // Streamed export: pages are rendered and imposed ONE SHEET SIDE at a
    // time, so only the current side's page plates are ever in memory (the
    // previous implementation held every page's plates for every ink before
    // the first download — gigabytes on long multi-page documents).
    const pageOrder = State.project.pageOrder;
    const pageCount = pageOrder.length;

    // Cheap pre-flight over layer records only (no bitmap decoding): the
    // global ink list, the total layer count for the metrics readout, and the
    // reference page for the sheet layout (matches the previous behavior of
    // sizing imposition from the first page with content).
    const scan = await this._scanPages(pageOrder);
    const colors = scan.colors;

    const refPage = scan.firstContentPage;
    // Booklet grids are fixed by the fold structure (folio 2-up, quarto 2×2,
    // octavo 4×2), so the layout must be computed for that grid — not the
    // free N-up grid — or cells end up smaller than the page and every page
    // is silently shrunk. Only the paper orientation / page rotation vary.
    const refW = refPage?.width || CANVAS_W;
    const refH = refPage?.height || CANVAS_H;
    const sheetLayout = binding === 'saddle-stitch'
      ? calculateBookletLayout(refW, refH, bookletLayout, targetSheetSize, customTargetW, customTargetH)
      : calculateLayout(refW, refH, targetSheetSize, customTargetW, customTargetH);
    const plan = computeSheetPlan(pageCount, sheetLayout, binding, bookletLayout, 0);

    // Blank sides (an ink with nothing printed anywhere on the side) are
    // skipped, so the total is an upper bound and shrinks as blanks are found.
    let totalPlates = plan.length * colors.length;
    prog.begin(totalPlates);
    const startedAt = performance.now();

    // Saddle-stitch pairing: reader page index → the spread it belongs to.
    const spreads = computeSpreads(pageOrder, 'saddle-stitch');
    const readerSpreadIds = this._genuineReaderSpreadIds(pageOrder);
    const spreadOfPage = this._spreadIndexOfPages(pageOrder, spreads);

    let bytes = 0;
    let done = 0;
    let skippedPlates = 0;
    this._peakLivePlates = 0;
    this._livePlates = 0;
    this._resetMemoryStats();

    for (let si = 0; si < plan.length; si++) {
      const side = plan[si];
      prog.textContent = `Sheet ${si + 1} of ${plan.length} · preparing`;
      // Resolve this side's pages once; the targets hold layer records only,
      // so every ink below reuses them without decoding anything twice. The
      // stage line names each page as its records are read.
      const sideTargets = await this._resolveSideTargets(side, pageOrder, spreads, spreadOfPage, readerSpreadIds, prog);

      // Compose, encode and download each ink for this side. An ink whose
      // plates all came up empty would only produce a blank white sheet —
      // skipped instead, so no empty plate file is saved.
      for (const color of colors) {
        if (this._cancelRequested) return this._reportCancelled(prog, { done, total: totalPlates, bytes, startedAt });
        const colorName = inkNameForHex(color);
        const colorSlug = colorName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
        const fileName = `${projectSlug}-${colorSlug}-sheet-${si + 1}.png`;
        prog.textContent = `Sheet ${si + 1} of ${plan.length} · ${colorName} ink · plate ${done + 1} of ${totalPlates}`;
        await new Promise(r => setTimeout(r, 0));

        const sideCanvas = newSheetCanvas(side);
        const sideCtx = sideCanvas.getContext('2d');

        // One page, one plate: draw it into its cell and drop it before the
        // next page is touched. Nothing but this sheet survives the loop. The
        // stage line follows each page through content check → layer load →
        // layer render → draw.
        let platesDrawn = 0;
        for (const { cell, pageIndex: pi, target } of sideTargets) {
          if (this._cancelRequested) return this._reportCancelled(prog, { done, total: totalPlates, bytes, startedAt });
          const pageOf = text => this._stage(prog, `${colorName} · page ${pi + 1} of ${pageCount} — ${text}`);

          await pageOf('checking content…');
          const plate = await this._renderInkForTarget(target, color, pageOf);
          if (!plate) {
            await pageOf('nothing printed in this ink');
            continue;
          }
          drawPageInCell(sideCtx, plate.canvas, cell, side.pageRotated, side.bleed, cell.extraRotation, plate.src);
          plate.canvas = null;
          platesDrawn += 1;
          this._plateDrawn();
        }

        if (!platesDrawn) {
          // Every page cell was empty in this ink: the sheet would be a blank
          // white plate. Save no file and shrink the progress total instead.
          skippedPlates += 1;
          totalPlates -= 1;
          prog.trim(1);
          await this._stage(prog, `${colorName} · nothing printed in this ink — plate skipped`);
          continue;
        }

        await this._stage(prog, `encoding ${fileName}…`);
        const blob = await sideCanvas.convertToBlob({ type: 'image/png' });
        bytes += blob.size;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = fileName;
        await this._stage(prog, `saving ${fileName}…`);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        await new Promise(r => setTimeout(r, 400));
        done += 1;
        prog.advance(1, { bytes: blob.size });
      }
    }

    for (const l of State.layers) { l._dirty = true; }
    Renderer.schedule();

    // With no blanks the file count is exactly sides × inks; otherwise report
    // what was actually saved and how many empty plates were left out.
    const plateSummary = skippedPlates
      ? `${skippedPlates} blank plate${skippedPlates === 1 ? '' : 's'} skipped`
      : `${plan.length} sides × ${colors.length} inks`;
    prog.finish(`Done! ${done} sheets — ${plateSummary} · ${pageCount} pages · ${scan.totalLayers} layers · ${formatBytes(bytes)} · ${formatDuration(performance.now() - startedAt)}`);
    appendKofiNotice(prog.element || prog);
    closeWindowAfterExport();
  },

  // Cheap pre-flight over layer RECORDS only — no bitmap decoding. Collects
  // the global ink list in first-seen page order (white never prints), the
  // total layer count, and the first page with content (the sheet layout
  // reference page, matching the previous first-non-empty-plate behavior).
  async _scanPages(pageOrder) {
    const colors = [];
    const seen = new Set();
    let totalLayers = 0;
    let firstContentPage = null;
    for (const pid of pageOrder) {
      const recs = await DB.getByIndex('layers', 'by-page', pid);
      totalLayers += recs.length;
      if (recs.length && !firstContentPage) {
        firstContentPage = await DB.get('pages', pid);
      }
      for (const c of this._inkColorsOf(recs)) {
        if (seen.has(c)) continue;
        seen.add(c);
        colors.push(c);
      }
    }
    return { colors, totalLayers, firstContentPage };
  },

  // Ink list contributed by one layer record — mirrors _buildPlateMap's
  // color derivation, but works on raw DB records (no hydration).
  _plateColorsOfRecord(rec) {
    if (rec.isColorSeparation) return rec.separationColors || [];
    if (isTwoToneShape(rec)) {
      const out = [];
      if (rec.shapeHasFill && rec.shapeFillColor) {
        for (const { hex } of this._expandInk(rec.shapeFillColor)) {
          if (!out.some(c => c.toUpperCase() === hex.toUpperCase())) out.push(hex);
        }
      }
      if (rec.shapeHasStroke && rec.shapeStrokeColor) {
        for (const { hex } of this._expandInk(rec.shapeStrokeColor)) {
          if (!out.some(c => c.toUpperCase() === hex.toUpperCase())) out.push(hex);
        }
      }
      return out;
    }
    if (rec.colorMode === 'gradient' && rec.gradient?.stops?.length >= 2) {
      const out = [];
      for (const stop of rec.gradient.stops) {
        for (const { hex } of this._expandInk(stop.color)) {
          if (!out.some(c => c.toUpperCase() === hex.toUpperCase())) out.push(hex);
        }
      }
      return out;
    }
    if (rec.colorMode === 'pattern' && rec.pattern) {
      const out = [];
      for (const hex of [rec.pattern.color1, rec.pattern.color2]) {
        for (const { hex: plateHex } of this._expandInk(hex)) {
          if (!out.some(c => c.toUpperCase() === plateHex.toUpperCase())) out.push(plateHex);
        }
      }
      return out;
    }
    const mixed = this._mixedInkEntries(rec);
    if (mixed) return mixed.map(m => m.hex);
    return rec.color ? [rec.color] : [];
  },

  _reportCancelled(prog, { done, total = 0, bytes = 0, startedAt = 0 }) {
    for (const l of State.layers) { l._dirty = true; }
    Renderer.schedule();
    const parts = [`Export cancelled — ${done}${total ? ` of ${total}` : ''} plate${done === 1 ? '' : 's'} saved`];
    if (bytes) parts.push(formatBytes(bytes));
    if (startedAt) parts.push(formatDuration(performance.now() - startedAt));
    prog.finish(`${parts.join(' · ')}.`);
  },

  // Ask the active export to stop after the current plate. Checked between
  // units of work, so cancellation lands within a second or two.
  requestCancel() {
    this._cancelRequested = true;
  },

  // Full-colour composite: layers are subtractively blended onto white,
  // ONE TILE at a time. The output canvas itself accumulates the result
  // (read tile → blend → write tile), so there is no page-sized
  // accumulator, no page-sized per-layer buffer, and the wasm blend runs
  // in place on tile-sized slices. Bit-identical to the previous
  // whole-page accumulator: the blend is per-pixel independent and the
  // per-tile base starts from exactly what earlier layers left there.
  async _renderComposite(layers, width, height, prog = null, label = '') {
    const outCanvas = new OffscreenCanvas(width, height);
    const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
    outCtx.fillStyle = '#fff';
    outCtx.fillRect(0, 0, width, height);
    const tiles = this._pageTiles(width, height);

    // Exclude mask layers — they render as part of their paired base layer.
    // Hydrated SVG layers carry no bitmaps (only _svgImage) — admit them, or
    // multi-page composite export silently drops every SVG layer.
    const visibleLayers = layers.filter(l => l.visible && !l.isMaskFor &&
      (l._processedCanvas || l._originalCanvas || (l.isSvg && l._svgImage) || l.isColorSeparation || l.isText));
    for (let li = 0; li < visibleLayers.length; li++) {
      const layer = visibleLayers[li];
      if (prog) {
        await this._stage(prog, label
          ? `${label}: blending layer ${li + 1} / ${visibleLayers.length}…`
          : `Blending layer ${li + 1} / ${visibleLayers.length}…`);
      }

      const sourceCanvas = await ImageProcessor.processLayer(layer, { forExport: true });
      if (!sourceCanvas) continue;
      const maskMemo = new Map();
      for (const tile of tiles) {
        const layerBuf = await this._renderLayerToBuffer(layer, sourceCanvas, width, height, layers, tile, maskMemo);
        const layerData = layerBuf.getContext('2d').getImageData(0, 0, tile.w, tile.h);
        this._notePageBuffer(tile.w * tile.h * 4);
        const imgData = outCtx.getImageData(tile.x, tile.y, tile.w, tile.h);
        this._notePageBuffer(tile.w * tile.h * 4);
        const base = new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
        const overlay = new Uint8Array(layerData.data.buffer, layerData.data.byteOffset, layerData.data.byteLength);
        if (window.blendSubtractiveInto) {
          window.blendSubtractiveInto(base, overlay);
        } else {
          base.set(window.blendSubtractive(base, overlay));
        }
        outCtx.putImageData(imgData, tile.x, tile.y);
      }
    }

    return outCanvas;
  },

  async exportComposite() {
    const prog = document.getElementById('composite-export-progress');
    this._resetMemoryStats();
    const projectSlug = document.getElementById('status-project').textContent.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
    const compositeLayout = document.querySelector('input[name="composite-layout"]:checked')?.value || '1up';
    const bookletLayout = document.querySelector('input[name="composite-booklet-layout"]:checked')?.value || 'folio';
    const targetSheetSize = document.getElementById('composite-target-size')?.value || 'letter';
    const customW = parseFloat(document.getElementById('composite-custom-width')?.value || '0') * 600;
    const customH = parseFloat(document.getElementById('composite-custom-height')?.value || '0') * 600;

    try {
      if (State.pages.length > 1) {
        await this._exportCompositeBooklet({
          prog,
          projectSlug,
          bookletLayout,
          targetSheetSize,
          customTargetW: customW,
          customTargetH: customH,
        });
      } else {
        await this._exportCompositeSingle({
          prog,
          projectSlug,
          compositeLayout,
        });
      }
    } catch (err) {
      console.error('Composite export failed:', err);
      prog.textContent = `Export failed: ${err.message}`;
    } finally {
      for (const l of State.layers) { l._dirty = true; }
      Renderer.schedule();
      prog.textContent = 'Done!';
      appendKofiNotice(prog);
      document.getElementById('btn-composite-go').disabled = false;
    }
  },

  async _exportCompositeSingle({ prog, projectSlug, compositeLayout }) {
    const outCanvas = await this._renderComposite(State.layers, CANVAS_W, CANVAS_H, prog);
    const compositeLayoutSuffix = compositeLayout !== '1up' ? `-${compositeLayout}` : '';

    prog.textContent = 'Encoding PNG…';
    await new Promise(r => setTimeout(r, 0));

    const spreadInfo = this._getSpreadSplitInfo();
    if (spreadInfo) {
      const { left, right } = this._splitCanvasByWidth(outCanvas, spreadInfo.leftWidth);
      const leftSlug = spreadInfo.leftPage.name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
      const rightSlug = spreadInfo.rightPage.name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');

      for (const [sideCanvas, sideSlug, sideDims] of [
        [left, leftSlug, { w: spreadInfo.leftWidth, h: spreadInfo.leftPage.height }],
        [right, rightSlug, { w: spreadInfo.rightWidth, h: spreadInfo.rightPage.height }],
      ]) {
        const tiled = this._tileCanvas(sideCanvas, compositeLayout, sideDims.w, sideDims.h);
        const blob = await tiled.convertToBlob({ type: 'image/png' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = `${projectSlug}-${sideSlug}-composite${compositeLayoutSuffix}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        await new Promise(r => setTimeout(r, 400));
      }
    } else {
      const tiledComposite = this._tileCanvas(outCanvas, compositeLayout, CANVAS_W, CANVAS_H);
      const blob = await tiledComposite.convertToBlob({ type: 'image/png' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${projectSlug}-composite${compositeLayoutSuffix}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
  },

  // Build per-page full-colour composites in reader order for a saddle-stitch
  // booklet. Returns Array(pageOrder.length) of canvas|null. Same spanning/crop
  // rule as _buildBookletPagePlates. Kept for the e2e harness, which needs every
  // composite in memory at once; the exporter streams them instead.
  async _buildBookletPageComposites(pageOrder, prog = null) {
    this._resetMemoryStats();
    const spreads = computeSpreads(pageOrder, 'saddle-stitch');
    const readerSpreadIds = this._genuineReaderSpreadIds(pageOrder);
    const spreadOfPage = this._spreadIndexOfPages(pageOrder, spreads);
    const pageComposites = Array(pageOrder.length).fill(null);

    for (let pi = 0; pi < pageOrder.length; pi++) {
      if (prog) {
        prog.textContent = `Loading page ${pi + 1} / ${pageOrder.length}…`;
        await new Promise(r => setTimeout(r, 0));
      }
      const { canvas } = await this._renderCompositeForPage(pageOrder, pi, spreads, spreadOfPage, readerSpreadIds, prog) || {};
      if (canvas) pageComposites[pi] = canvas;
    }

    return pageComposites;
  },

  async _exportCompositeBooklet({ prog, projectSlug, bookletLayout, targetSheetSize, customTargetW, customTargetH }) {
    // Rendered and imposed ONE SHEET SIDE at a time: pages are composited one
    // at a time into the sheet and released, so a booklet never holds every
    // page composite (and every finished sheet) at once. Spreads render
    // combined so layers crossing the centre fold survive the imposition.
    const pageOrder = State.project.pageOrder;
    const scan = await this._scanPages(pageOrder);
    const refPage = scan.firstContentPage;
    const sheetLayout = calculateBookletLayout(
      refPage?.width || CANVAS_W,
      refPage?.height || CANVAS_H,
      bookletLayout,
      targetSheetSize, customTargetW, customTargetH
    );
    const plan = computeSheetPlan(pageOrder.length, sheetLayout, 'saddle-stitch', bookletLayout, 0);

    const spreads = computeSpreads(pageOrder, 'saddle-stitch');
    const readerSpreadIds = this._genuineReaderSpreadIds(pageOrder);
    const spreadOfPage = this._spreadIndexOfPages(pageOrder, spreads);
    this._peakLivePlates = 0;
    this._livePlates = 0;

    for (let si = 0; si < plan.length; si++) {
      const side = plan[si];
      const sideTargets = await this._resolveSideTargets(side, pageOrder, spreads, spreadOfPage, readerSpreadIds, prog);
      const sheet = newSheetCanvas(side);
      const ctx = sheet.getContext('2d');

      for (const { cell, pageIndex: pi, target } of sideTargets) {
        prog.textContent = `Sheet ${si + 1} / ${plan.length} — page ${pi + 1} / ${pageOrder.length}…`;
        await new Promise(r => setTimeout(r, 0));

        const composite = await this._renderCompositeForTarget(target, pi, prog);
        if (!composite) continue;
        drawPageInCell(ctx, composite.canvas, cell, side.pageRotated, side.bleed, cell.extraRotation, composite.src);
        composite.canvas = null;
        this._plateDrawn();
      }

      prog.textContent = `Encoding sheet ${si + 1} / ${plan.length}…`;
      await new Promise(r => setTimeout(r, 0));
      const blob = await sheet.convertToBlob({ type: 'image/png' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${projectSlug}-composite-sheet-${si + 1}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      await new Promise(r => setTimeout(r, 400));
    }
  },
};
