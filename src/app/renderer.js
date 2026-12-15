/* ═══════════════════════════════════════════════════════════════════
   Renderer & Transform
   ═══════════════════════════════════════════════════════════════════ */

import { State, selectedLayer } from './state.js';
import { CANVAS_W, CANVAS_H, CANVAS_PAD, setCanvasPad } from './constants.js';
import { verticalCenterGuideXs, horizontalCenterGuideYs } from './center-guides.js';
import { selectionBounds } from './selection-bounds.js';
import { ImageProcessor } from './image-processor.js';

const displayCanvas   = document.getElementById('display-canvas');
const dCtx            = displayCanvas.getContext('2d');
export const overlayCanvas = document.getElementById('interaction-overlay');
const oCtx            = overlayCanvas.getContext('2d');

/**
 * The document canvas backing stores are capped: at high zoom the CSS-size
 * backing store used to scale with the page (a letter page at 2× would be
 * 10200×13200 ≈ 134 megapixels per canvas, reallocated and fully repainted on
 * every zoom step — the source of "zooming slows the app down"). Above the
 * cap the backing store is at a proportionally smaller resolution and the
 * context is scaled up, so document coordinates still map 1:1 to screen px.
 * Past the cap the backing dimensions stop growing, so zooming no longer
 * reallocates anything at all.
 *
 * The caps only bite on very large pages/zooms: every page type at zoom ≤ 1
 * keeps its previous full-resolution 1:1 backing store.
 */
const CANVAS_MAX_EDGE   = 8192;
const CANVAS_MAX_PIXELS = 40 * 1024 * 1024; // ~40 MP per canvas
// Draw cadence while a mask brush stroke is active (see schedule()): dabs
// land on every pointermove, but the mask composites only re-render at
// this interval. Lower number = smoother preview, higher CPU.
const MASK_STROKE_FRAME_MS = 32;
// When a full-quality repaint completed/settled less than this long ago,
// zoom steps are served with the existing backing-store stretch as a cheap
// preview while the pending settle coalesces them into one full repaint.
const PAINT_COALESCE_MS = 100;

function capScale(cssW, cssH) {
  const edge = Math.min(1, CANVAS_MAX_EDGE / Math.max(cssW, cssH));
  const area = Math.min(1, Math.sqrt(CANVAS_MAX_PIXELS / (cssW * cssH)));
  return Math.max(0.05, Math.min(edge, area));
}

/* Render-cache invalidation keys: the caches below store *references to the
   source bitmaps* (_processedCanvas / _maskCanvas are replaced wholesale
   whenever a layer is re-processed) plus the mask revision counters, and
   compare them with plain === on reuse. Reference identity is the exact
   invalidation signal — no registry bookkeeping involved. */
function sameRefs(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export const Renderer = {

  _displayScale: 1,  // backing px per CSS px on the document canvas
  _overlayScale: 1,  // backing px per CSS px on the interaction overlay
  _lastFullPaintAt: 0,
  // Active brush strokes (mask-draw / mask-erase pointer sessions). While
  // > 0, per-frame composite rebuilds switch to viewport-slice caches:
  // every dab invalidates the painted-mask composites, so a stroke would
  // otherwise re-render full megapixel-class buffers per frame per masked
  // layer — which made the brush stop responding on projects with many
  // diffed masks.
  _brushDepth: 0,
  // Wall timestamp of the last completed draw; used by schedule()'s
  // brush-stroke frame coalescing.
  _lastDrawAt: 0,
  // Offline counters used by the zoom-performance test suite:
  // how often each composite cache had to be rebuilt, how many zoom
  // steps were served with the cheap preview blit instead of a full repaint,
  // and how often the backing stores were actually reallocated (zoom
  // bursts must coalesce into one settle-time reallocation; the reported
  // "zoomed-in projects crash the whole computer" came from allocating
  // megapixel-class backing stores per zoom step, outpacing the GC).
  _stats: { imageMaskBuilds: 0, paintedMaskBuilds: 0, previewBlits: 0, backingReallocs: 0 },

  init() { this.resize(); },

  // Brush-stroke session tracking: see _brushDepth above.
  beginBrushStroke() {
    // Mask painting composites at State.zoom; if a zoom step is still pending
    // the backing store would be at the old scale, causing the layer to jump.
    if (State.zoomDebounceTimer) this._settleZoom();
    this._brushDepth++;
  },
  endBrushStroke() { if (this._brushDepth > 0) this._brushDepth--; },

  // CSS-pixel size of the document area (independent of the backing scale)
  _docSize() {
    return {
      w: Math.round(CANVAS_W * State.zoom),
      h: Math.round(CANVAS_H * State.zoom),
    };
  },

  resize() {
    const z = State.zoom;
    const dw = Math.round(CANVAS_W * z);
    const dh = Math.round(CANVAS_H * z);
    const padPx = Math.round(CANVAS_PAD * z);
    // Ensure the overlay always covers the full page on every side: rounding
    // the sum separately from its terms can make the overlay 1px short,
    // leaving the page's bottom/right edge outside the interactive area (seen
    // in Firefox as a strip where content cannot be placed).
    const ow = Math.max(Math.round((CANVAS_W + CANVAS_PAD * 2) * z), dw + padPx * 2);
    const oh = Math.max(Math.round((CANVAS_H + CANVAS_PAD * 2) * z), dh + padPx * 2);

    // A zoom step resizes the CSS box immediately so the browser can stretch
    // the existing backing store as a cheap preview. The backing-store
    // reallocation and per-layer quality reprocess are debounced to settle —
    // but while zoom is pending, any draw (scroll, mask brush strokes) would
    // composite State.zoom geometry into the old-sized backing store and make
    // layers appear to jump. Callers that need correct interactive rendering
    // (e.g. mask brush strokes) force a settle via _settleZoom() first.
    displayCanvas.style.width = dw + 'px';
    displayCanvas.style.height = dh + 'px';
    overlayCanvas.style.width = ow + 'px';
    overlayCanvas.style.height = oh + 'px';
    overlayCanvas.style.top = -padPx + 'px';
    overlayCanvas.style.left = -padPx + 'px';
    this._overlaySize = { w: ow, h: oh };

    // On-canvas text editing caret must track zoom — commit the edit.
    document.dispatchEvent(new CustomEvent('sc-zoom'));

    // Rapid zoom steps are served as CSS-stretched preview blits of the
    // existing backing store while the debounced settle coalesces them into
    // a single full-quality repaint. Count steps that fall within the
    // coalesce window of a recent full paint as preview blits.
    if (performance.now() - this._lastFullPaintAt < PAINT_COALESCE_MS) {
      this._stats.previewBlits++;
    }

    if (State.zoomDebounceTimer) clearTimeout(State.zoomDebounceTimer);
    State.zoomDebounceTimer = setTimeout(() => this._settleZoom(), 150);
  },

  /**
   * Realize the backing stores at the current State.zoom. Safe to call when
   * no settle is pending. Used by the zoom debounce and by interactions that
   * require the backing store and State.zoom to be consistent immediately
   * (mask brush strokes), preventing visual jumps while zoomed/scrolled.
   */
  _settleZoom() {
    if (State.zoomDebounceTimer) {
      clearTimeout(State.zoomDebounceTimer);
      State.zoomDebounceTimer = null;
    }
    const zz = State.zoom;
    const w = Math.round(CANVAS_W * zz);
    const h = Math.round(CANVAS_H * zz);
    const padPx = Math.round(CANVAS_PAD * zz);
    // Match resize(): overlay CSS/logical size must fully contain the page so
    // pointer events and drawing reach the bottom/right edges in all browsers.
    const oW = Math.max(Math.round((CANVAS_W + CANVAS_PAD * 2) * zz), w + padPx * 2);
    const oH = Math.max(Math.round((CANVAS_H + CANVAS_PAD * 2) * zz), h + padPx * 2);
    const dScale = capScale(w, h);
    const oScale = capScale(oW, oH);
    // Ceil so the backing store fully covers the CSS/document area; the
    // transform uses the actual backing/doc ratio so drawing spans every
    // backing pixel. Rounding down or using a mismatched scale could leave
    // an unpainted strip at the page edge (seen in Firefox as a thin white,
    // unplaceable bottom strip).
    const dw = Math.max(1, Math.ceil(w * dScale));
    const dh = Math.max(1, Math.ceil(h * dScale));
    const ow = Math.max(1, Math.ceil(oW * oScale));
    const oh = Math.max(1, Math.ceil(oH * oScale));
    this._displayScale = dw / Math.max(1, w);
    this._overlayScale = ow / Math.max(1, oW);
    if (displayCanvas.width !== dw || displayCanvas.height !== dh ||
        overlayCanvas.width !== ow || overlayCanvas.height !== oh) {
      displayCanvas.width = dw;
      displayCanvas.height = dh;
      overlayCanvas.width = ow;
      overlayCanvas.height = oh;
      this._stats.backingReallocs++;
    }
    for (const layer of State.layers) {
      if (!layer._processedAtZoom) { layer._zoomRefreshNeeded = true; continue; }
      const ratio = zz / layer._processedAtZoom;
      if (ratio > 1.3 || ratio < 0.7) {
        layer._zoomRefreshNeeded = true;
      }
    }
    this._lastFullPaintAt = performance.now();
    this.schedule();
  },

  // Reset the scaled document-coordinate transform on a display-area context
  _beginDocTransform(ctx, scale) {
    try {
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      return true;
    } catch (_e) {
      return false;
    }
  },

  schedule() {
    if (State.renderPending) return;
    State.renderPending = true;
    // Brush strokes coalesce frames: dabs keep landing in the mask bitmap
    // on every pointermove (cheap), while the mask-composite rebuilds only
    // rendered at MASK_STROKE_FRAME_MS — an intentionally choppier but
    // smooth-feeding preview, so a heavy frame can't starve the input
    // loop that makes masks feel slow.
    const delay = this._brushDepth > 0
      ? Math.max(0, MASK_STROKE_FRAME_MS - (performance.now() - this._lastDrawAt))
      : 0;
    const run = async () => {
      try {
        await this.draw();
      } catch (err) {
        // Firefox can put a canvas context into a persistent error state
        // during extreme resize/zoom operations; drop the frame instead
        // of surfacing an uncaught page error — but log it, because a
        // silent dropped frame leaves the canvas blank with no trace.
        console.warn('[renderer] draw frame dropped:', err && err.message || err);
      }
      State.renderPending = false;
      this._lastDrawAt = performance.now();
    };
    if (delay > 0) setTimeout(() => requestAnimationFrame(run), delay);
    else requestAnimationFrame(run);
  },

  _getLayerScreenBounds(layer, z) {
    const cx = (layer.x + layer.width / 2) * z;
    const cy = (layer.y + layer.height / 2) * z;
    const hw = layer.width / 2 * z;
    const hh = layer.height / 2 * z;
    const angle = layer.rotation * Math.PI / 180;
    const cos = Math.abs(Math.cos(angle));
    const sin = Math.abs(Math.sin(angle));
    const halfDiagW = hw * cos + hh * sin;
    const halfDiagH = hw * sin + hh * cos;
    return {
      left: cx - halfDiagW,
      top: cy - halfDiagH,
      right: cx + halfDiagW,
      bottom: cy + halfDiagH,
      width: Math.ceil(halfDiagW * 2),
      height: Math.ceil(halfDiagH * 2),
    };
  },

  /**
   * Whether a layer's screen bounds fall entirely outside the viewport
   * rect (computed once per draw and passed in). Derived purely from
   * geometry — no DOM reads per layer (culling used to re-read
   * canvas-scroll geometry per layer per frame, one forced-layout pass
   * per intersect test).
   */
  _layerCulledByClip(layer, z, clip) {
    const b = this._getLayerScreenBounds(layer, z);
    return b.right < clip.left || b.left > clip.left + clip.width ||
      b.bottom < clip.top || b.top > clip.top + clip.height;
  },

  /**
   * Visible viewport mapped into display-canvas coordinates and clamped to
   * the canvas ({left, top, width, height}), or null when there is nothing
   * meaningful to clip to. A small margin around the slice keeps antialiased
   * slice borders seamless while panning.
   */
  _getViewportClipRect(docW = this._docSize().w, docH = this._docSize().h) {
    const scroll = document.getElementById('canvas-scroll');
    if (!scroll) return null;
    // Position of the display canvas in the scroll container's content
    // coordinates. The display canvas's offsetParent is the positioned
    // canvas-wrapper, whose offsetParent is not necessarily the scroll
    // container, so summing offsetTop values is wrong; use rect deltas.
    const scrollRect = scroll.getBoundingClientRect();
    const canvasRect = displayCanvas.getBoundingClientRect();
    const canvasOffsetLeft = canvasRect.left - scrollRect.left + scroll.scrollLeft;
    const canvasOffsetTop  = canvasRect.top  - scrollRect.top  + scroll.scrollTop;
    const x0 = scroll.scrollLeft - canvasOffsetLeft;
    const y0 = scroll.scrollTop  - canvasOffsetTop;
    const x1 = x0 + scroll.clientWidth;
    const y1 = y0 + scroll.clientHeight;
    const MARGIN = 8;
    // Clamp to the document/page bounds in CSS/z-space. Using the backing
    // store's derived size (backing / _displayScale) can drift from the
    // actual document size by rounding, which would clip or exclude a strip
    // at the page edge and make content there unrenderable/unplaceable.
    const left = Math.max(0, Math.floor(x0 - MARGIN));
    const top = Math.max(0, Math.floor(y0 - MARGIN));
    const right = Math.min(docW, Math.ceil(x1 + MARGIN));
    const bottom = Math.min(docH, Math.ceil(y1 + MARGIN));
    const width = right - left, height = bottom - top;
    if (width <= 0 || height <= 0) return null;
    return { left, top, width, height };
  },

  /**
   * Visible viewport in display-canvas coordinates, UNCLAMPED to the
   * canvas — scroll positions past the document must still cull layers
   * that live inside the canvas (the viewport "overlooks" it there).
   * Read once per draw and passed to per-layer tests so no per-layer
   * forced-layout reads remain; culling used to re-read the scroll
   * container geometry per layer per frame.
   */
  _viewportRect() {
    const scroll = document.getElementById('canvas-scroll');
    if (!scroll) return null;
    // Same scroll-content coordinate space as _getViewportClipRect; offsetTop
    // chains are wrong when the scroll container is not the offset parent.
    const scrollRect = scroll.getBoundingClientRect();
    const canvasRect = displayCanvas.getBoundingClientRect();
    const canvasOffsetLeft = canvasRect.left - scrollRect.left + scroll.scrollLeft;
    const canvasOffsetTop  = canvasRect.top  - scrollRect.top  + scroll.scrollTop;
    return {
      left: scroll.scrollLeft - canvasOffsetLeft,
      top: scroll.scrollTop - canvasOffsetTop,
      width: scroll.clientWidth,
      height: scroll.clientHeight,
    };
  },

  /**
   * Screen-space extent of a layer ({left, top, width, height} in canvas
   * coordinates) used as the compositing extent: the layer's rotated
   * bounding box, shrunk to the visible viewport slice when a clip rect is
   * available. Returns null when the slice is empty. Draws without a clip
   * (export, off-screen analysis, merge previews) pass clip = null and get
   * the exact full bounding box — the pre-existing uncullable behavior.
   */
  _layerViewportSlice(layer, z, clip) {
    const b = this._getLayerScreenBounds(layer, z);
    if (!clip) {
      return { left: b.left, top: b.top, width: b.width, height: b.height };
    }
    const left = Math.max(b.left, clip.left);
    const top = Math.max(b.top, clip.top);
    const right = Math.min(b.right, clip.left + clip.width);
    const bottom = Math.min(b.bottom, clip.top + clip.height);
    if (right <= left || bottom <= top) return null;
    return {
      left,
      top,
      width: Math.ceil(right - left) + 1,
      height: Math.ceil(bottom - top) + 1,
    };
  },

  async draw() {
    if (!this._beginDocTransform(dCtx, this._displayScale)) return;
    await this.drawLayers(dCtx, State.layers, this._docSize().w, this._docSize().h, State.zoom);
    if (State.showMargins) this.drawMargins();
    if (State.showGrid) this.drawGrid();
    this.drawCenterGuides();
    this.drawOverlay();
  },

  async drawLayers(targetCtx, layers, width, height, zoom, skipCulling = false) {
    // Reset composite mode — ensures white paper fill is correct regardless of prior state
    targetCtx.globalCompositeOperation = 'source-over';
    targetCtx.clearRect(0, 0, width, height);
    targetCtx.fillStyle = '#fff';
    targetCtx.fillRect(0, 0, width, height);
    // Culling: for on-screen draws only the visible viewport slice needs
    // content (scrolling reschedules a draw, so the rest of the canvas is
    // always repainted as it re-enters view). Clipping the context keeps
    // every full-page blit from being rasterized outside the viewport, and
    // lets masked layers build their intermediate buffers at slice size.
    // Culling reads the scroll viewport ONCE (unclamped to the canvas:
    // scroll positions past the document still overlook canvas content)
    // and per-layer tests avoid any forced-layout reads.
    const clipRect = skipCulling ? null : this._getViewportClipRect(width, height);
    const viewRect = skipCulling ? null : this._viewportRect();

    for (const layer of layers) {
      if (!layer.visible) continue;
      if (layer.isMaskFor) continue; // rendered as part of the masked layer below it
      // A text layer being edited on-canvas is represented by its live editor
      // overlay; skip its (stale) rasterization until the edit commits.
      if (layer.id === State.textEditingId) continue;
      if (viewRect && this._layerCulledByClip(layer, zoom, viewRect)) continue;
      if (layer._dirty || layer._zoomRefreshNeeded) await ImageProcessor.processLayer(layer);
      if (!layer._processedCanvas) continue;
      targetCtx.save();
      if (clipRect) {
        targetCtx.beginPath();
        targetCtx.rect(clipRect.left, clipRect.top, clipRect.width, clipRect.height);
        targetCtx.clip();
      }
      if (layer.imageMaskIds?.length) {
        await this._compositeLayerWithImageMask(targetCtx, layer, zoom, layers, clipRect);
      } else {
        this._applyTransform(targetCtx, layer, zoom);
        this._compositeLayer(targetCtx, layer, zoom, clipRect);
      }
      targetCtx.restore();
    }
  },

  _applyTransform(ctx, layer, scale, isOverlay = false) {
    const pad = isOverlay ? CANVAS_PAD * scale : 0;
    const cx = (layer.x + layer.width / 2) * scale;
    const cy = (layer.y + layer.height / 2) * scale;
    ctx.translate(cx + pad, cy + pad);
    ctx.rotate(layer.rotation * Math.PI / 180);
    ctx.scale(layer.flipH ? -1 : 1, layer.flipV ? -1 : 1);
    ctx.translate(-layer.width / 2 * scale, -layer.height / 2 * scale);
  },

  /**
   * Painted-mask composite of a layer (processed pixels ∩ mask alpha),
   * cached on the layer in the `layer._maskComposite` slot. Two cache
   * shapes share that slot:
   *   - Slice mode (while a brush stroke is active and a viewport clip is
   *     available): the composite is rebuilt *per frame* whenever the mask
   *     revision moved (every dab bumps it), so it is built at viewport-
   *     *slice* size with the layer transform baked in. Rebuilding the
   *     full processed bitmap megapixel-class (up to 4K×4K) per brush
   *     frame per masked layer is what made brushes unresponsive on
   *     projects with many diffed masks. Reused while the slice origin
   *     and the zoom fidelity band hold (same band as the image-mask
   *     composite).
   *   - Full mode: the previous zoom-invariant full-bitmap composite
   *     (unchanged), used outside brush strokes and for export / off-screen
   *     draws; a full-mode cache survives zoom and pan as before.
   * Both carry source references (processed canvas + mask canvas + mask
   * revision) that make them self-invalidating.
   */
  _paintedCompFor(layer, z, rect = null) {
    const sliceMode = !!(rect && this._brushDepth > 0);
    const rev = layer._maskRev || 0;
    const cache = layer._maskComposite;
    if (
      cache &&
      cache._isSlice === sliceMode &&
      cache._srcRef === layer._processedCanvas &&
      cache._srcMask === layer._maskCanvas &&
      cache._srcMaskRev === rev
    ) {
      if (!sliceMode) return cache; // full mode is zoom-invariant
      // Slice buffers bake zoom-scaled geometry and are blitted 1:1, so a
      // reuse is only valid at the SAME zoom. The old zoom-fidelity band
      // (reuse within 0.7×..1.3×) was wrong here: when the layer covers the
      // viewport the slice bounds equal the viewport clip rect, which does
      // not scale with zoom — so bounds equality held across an in-band
      // zoom change and the stale-geometry buffer was blitted, shifting the
      // rendered pair until a scroll/zoom rebuild.
      if (
        cache._boundsLeft === rect.left && cache._boundsTop === rect.top &&
        z === cache._zoomRef
      ) {
        return cache;
      }
    }
    const comp = sliceMode
      ? this._buildSliceMaskComposite(layer, z, rect)
      : this._buildPaintedMaskComposite(layer);
    layer._maskComposite = comp;
    this._stats.paintedMaskBuilds++;
    return comp;
  },

  /**
   * Slice-mode painted-mask composite: covers exactly the z-space rect
   * (origin at rect.left/top) the image-mask/painted compositing will
   * blit it into, so callers re-use it with drawImage(comp, rect coords)
   * and no further scaling.
   */
  _buildSliceMaskComposite(layer, z, rect) {
    const cache = new OffscreenCanvas(Math.ceil(rect.width), Math.ceil(rect.height));
    const cCtx = cache.getContext('2d');
    cCtx.imageSmoothingQuality = layer.isText ? 'high' : 'medium';
    cCtx.translate(
      ((layer.x + layer.width / 2) * z) - rect.left,
      ((layer.y + layer.height / 2) * z) - rect.top
    );
    cCtx.rotate(layer.rotation * Math.PI / 180);
    cCtx.scale(layer.flipH ? -1 : 1, layer.flipV ? -1 : 1);
    cCtx.translate(-layer.width / 2 * z, -layer.height / 2 * z);
    cCtx.drawImage(layer._processedCanvas, 0, 0, layer.width * z, layer.height * z);
    cCtx.globalCompositeOperation = 'destination-in';
    cCtx.drawImage(layer._maskCanvas, 0, 0, layer.width * z, layer.height * z);
    // Source references make the cache self-invalidating; _isSlice marks
    // the shape so it is never confused with the full-mode cache.
    cache._srcRef = layer._processedCanvas;
    cache._srcMask = layer._maskCanvas;
    cache._srcMaskRev = layer._maskRev || 0;
    cache._zoomRef = z;
    cache._boundsLeft = rect.left;
    cache._boundsTop = rect.top;
    cache._isSlice = true;
    return cache;
  },

  /**
   * Full-mode painted-mask composite: built at the layer's *processed*
   * resolution and zoom-invariant, so every zoom-level redraw is a single
   * scaled drawImage. Used outside brush strokes and for export /
   * off-screen draws.
   */
  _buildPaintedMaskComposite(layer) {
    const sw = layer._processedCanvas.width;
    const sh = layer._processedCanvas.height;
    const cache = new OffscreenCanvas(sw, sh);
    const cCtx = cache.getContext('2d');
    cCtx.imageSmoothingQuality = layer.isText ? 'high' : 'medium';
    cCtx.drawImage(layer._processedCanvas, 0, 0);
    cCtx.globalCompositeOperation = 'destination-in';
    cCtx.drawImage(layer._maskCanvas, 0, 0, sw, sh);
    // Source references make the cache self-invalidating; _isSlice marks
    // the shape so it is never confused with the slice-mode cache.
    cache._srcRef = layer._processedCanvas;
    cache._srcMask = layer._maskCanvas;
    cache._srcMaskRev = layer._maskRev || 0;
    cache._isSlice = false;
    return cache;
  },

  _compositeLayer(ctx, layer, z, clip = null) {
    const dw = layer.width * z, dh = layer.height * z;
    ctx.globalCompositeOperation = 'multiply';
    const quality = ctx.imageSmoothingQuality;
    if (layer.isText) ctx.imageSmoothingQuality = 'high';
    if (!layer._maskCanvas) {
      // The caller's viewport clip (when set) makes the browser rasterize
      // only the visible slice of this full-layer blit.
      ctx.drawImage(layer._processedCanvas, 0, 0, dw, dh);
      ctx.imageSmoothingQuality = quality;
      return;
    }
    let rect = null;
    if (clip) {
      // Painted-mask compositing here draws through an intermediate buffer;
      // size it to the visible slice instead of the whole layer. Combined
      // with the zoom-invariant composite above, painting keeps buffer
      // rebuild AND per-frame rasterization bounded to the viewport.
      rect = this._layerViewportSlice(layer, z, clip);
      if (!rect) { ctx.imageSmoothingQuality = quality; return; }
    }
    // Dispatch to the right cache shape: slice-mode (per-frame brush
    // rebuilds, direct blit below) or the zoom-invariant full mode.
    const comp = this._paintedCompFor(layer, z, rect);
    if (comp._isSlice) {
      // Slice-mode composite already has the layer transform baked for
      // this slice: blit it straight into place in canvas coordinates.
      // rect is in CSS/z-space, so the blit must re-apply the document
      // scale the caller drew under (drawLayers wraps every composite
      // in save/restore).
      ctx.save();
      ctx.setTransform(this._displayScale, 0, 0, this._displayScale, 0, 0);
      ctx.globalCompositeOperation = 'multiply';
      ctx.imageSmoothingQuality = layer.isText ? 'high' : quality;
      ctx.drawImage(comp, rect.left, rect.top);
      ctx.restore();
    } else {
      ctx.drawImage(comp, 0, 0, dw, dh);
    }
    ctx.imageSmoothingQuality = quality;
  },

  async _compositeLayerWithImageMask(ctx, layer, z, layerSet = State.layers, clip = null) {
    const maskLayers = (layer.imageMaskIds || [])
      .map(id => layerSet.find(l => l.id === id))
      .filter(ml => ml);

    if (!maskLayers.length) {
      // No valid mask layers — fall back to normal rendering
      this._applyTransform(ctx, layer, z);
      this._compositeLayer(ctx, layer, z, clip);
      return;
    }

    // Compositing extent: the layer's rotated bbox, shrunk to the visible
    // viewport slice when a clip rect is available — the old full-bbox
    // buffers (two per mask per frame, rasterized and read back fully) were
    // a major share of the per-mask-paint cost at high zoom.
    const b = this._layerViewportSlice(layer, z, clip);
    if (!b) return;
    const cw = b.width, ch = b.height;

    // The composition below (base layer + alpha-inverted masks) is
    // zoom-invariant: recompute it only when a source bitmap changed or when
    // the cached zoom is far enough away to lose visible fidelity (>1.3× or
    // <0.7×, matching the processed-layer reprocess threshold). The per-frame
    // cost then falls to a single scaled drawImage, which keeps deep-zoom
    // redraws cheap instead of allocating buffers and running per-pixel alpha
    // inversion loops on every frame.
    const currentRefs = () => [
      layer._processedCanvas ?? null, layer._maskCanvas ?? null, layer._maskRev || 0,
      ...maskLayers.flatMap(ml => [
        ml._processedCanvas ?? null, ml._maskCanvas ?? null, ml._maskRev || 0,
      ]),
    ];
    // Mask layers of this base are only processed HERE (drawLayers skips
    // isMaskFor layers), so a dirty mask must be processed BEFORE the
    // cache check: processing is async (process worker), and if the job
    // had not landed when the cache was first built, the cached refs
    // would pin the stale (null) processed bitmap and the mask would
    // never render. Processing here lets the next draw retry until the
    // flag clears.
    for (const maskLayer of maskLayers) {
      if (maskLayer._dirty) await ImageProcessor.processLayer(maskLayer);
    }

    let cache = layer._imageMaskComposite;
    // The cache covers the compositing slice it was built for: its origin
    // (which moves on scroll/pan) must match, otherwise the stale buffer
    // would be blitted at the wrong place. The zoom must match exactly:
    // the buffer's geometry is baked for its zoom, and the bounds origin
    // does NOT scale with zoom when the layer covers the viewport (slice
    // == viewport clip rect) — the old in-band reuse rendered stale zoom
    // geometry, shifting the pair until a scroll/zoom rebuild.
    if (
      cache && sameRefs(cache._srcRefs, currentRefs()) &&
      cache._boundsLeft === b.left && cache._boundsTop === b.top &&
      z === cache._zoomRef
    ) {
      ctx.globalCompositeOperation = 'multiply';
      ctx.drawImage(cache, b.left, b.top, cw, ch);
      return;
    }
    cache = null;

    // Buffer A: render base layer at tight bounds (source-over on transparent),
    // at the current zoom's fidelity level
    const layerBuf = new OffscreenCanvas(cw, ch);
    const lCtx = layerBuf.getContext('2d');
    lCtx.save();
    lCtx.translate(
      ((layer.x + layer.width / 2) * z) - b.left,
      ((layer.y + layer.height / 2) * z) - b.top
    );
    lCtx.rotate(layer.rotation * Math.PI / 180);
    lCtx.scale(layer.flipH ? -1 : 1, layer.flipV ? -1 : 1);
    lCtx.translate(-layer.width / 2 * z, -layer.height / 2 * z);
    const dw = layer.width * z, dh = layer.height * z;
    if (layer.isText) lCtx.imageSmoothingQuality = 'high';
    // Slice-size matching the bounds computed above (origin -b.left/top):
    // every drawImage below lands in this same coordinate space.
    if (layer._maskCanvas) {
      // Painted-mask composite is cached on the source bitmaps; during
      // brush strokes it is rebuilt per frame at slice size, outside
      // strokes it is the zoom-invariant full composite drawn scaled.
      const comp = this._paintedCompFor(layer, z, b);
      if (comp._isSlice) {
        // The slice composite has the layer transform baked in for this
        // rect (origin at rect.left/top), like the blit in _compositeLayer.
        // Drawing it under the transform above would apply the transform
        // a second time and displace the base by its own top-left offset
        // within the viewport — the reported "mask shifts when I paint
        // after zooming in" (the displaced stroke frame persists until a
        // scroll/zoom redraw, since pointerup schedules no repaint).
        lCtx.save();
        lCtx.setTransform(1, 0, 0, 1, 0, 0);
        lCtx.drawImage(comp, 0, 0);
        lCtx.restore();
      } else {
        lCtx.drawImage(comp, 0, 0, dw, dh);
      }
    } else {
      lCtx.drawImage(layer._processedCanvas, 0, 0, dw, dh);
    }
    lCtx.restore();

    // Apply each mask sequentially — each further clips the base layer
    for (const maskLayer of maskLayers) {
      if (!maskLayer._processedCanvas) continue;
      if (maskLayer._dirty) await ImageProcessor.processLayer(maskLayer);
      if (!maskLayer._processedCanvas) continue;

      // Inverted-alpha mask slice (show-base where no ink), cached
      // per mask layer during brush strokes: only masks whose bitmap
      // actually changed are rebuilt each frame, instead of re-reading
      // and inverting every mask's pixels per frame.
      lCtx.globalCompositeOperation = 'destination-in';
      lCtx.drawImage(this._maskAlphaBufFor(maskLayer, z, b), 0, 0);
    }

    // Composite the masked result onto the main canvas using multiply.
    // Source references are recorded AFTER processing so the stored key
    // reflects the canvases the cache was actually built from.
    cache = layerBuf;
    cache._srcRefs = currentRefs();
    cache._zoomRef = z;
    cache._boundsLeft = b.left;
    cache._boundsTop = b.top;
    layer._imageMaskComposite = cache;
    this._stats.imageMaskBuilds++;
    ctx.globalCompositeOperation = 'multiply';
    ctx.drawImage(cache, b.left, b.top);
  },

  /**
   * Buffer for one image-mask layer, in the z-space rect `rect` (origin at
   * rect.left/top): the mask layer's ink, restricted to its own painted
   * mask when present, with the ALPHA INVERTED so it masks the base via
   * destination-in (ink cuts the base away, no ink shows it).
   *
   * During brush strokes the result is cached per mask layer, keyed on its
   * source bitmaps + mask revision + slice origin + zoom band. Together
   * with reusing painted-mask composites this reduces per-stroke-frame
   * mask work from "every mask of the group, with per-pixel readback" to
   * "only the mask being painted", which used to make the brush stop
   * responding on projects with many diffed masks.
   *
   * The inversion is a canvas composite rather than a JS loop: a fully
   * opaque source fill through 'xor' (Porter-Duff XOR: α = αs·(1−αd) with
   * αs = 1) leaves α = 1 − αd — exactly what the old
   * `d[i+3] = 255 - d[i+3]` loop did, without the megapixel
   * getImageData/putImageData round trips. Only the alpha channel is
   * consumed downstream (destination-in), so the fill color is irrelevant.
   */
  _maskAlphaBufFor(maskLayer, z, rect) {
    const cacheable = !!(rect && this._brushDepth > 0);
    const rev = maskLayer._maskRev || 0;
    const cache = cacheable ? maskLayer._maskAlphaSlice : null;
    if (
      cache &&
      cache._srcRef === maskLayer._processedCanvas &&
      cache._srcMask === maskLayer._maskCanvas &&
      cache._srcMaskRev === rev
    ) {
      // Exact-zoom reuse only: the buffer's geometry is baked for its zoom
      // (see _paintedCompFor — bounds can coincide across an in-band zoom
      // when the slice degenerates to the viewport clip rect).
      if (
        cache._boundsLeft === rect.left && cache._boundsTop === rect.top &&
        z === cache._zoomRef
      ) {
        return cache.buf;
      }
    }

    // Render the mask layer, restricted to its painted-visible area, then
    // invert the alpha through an XOR fill (see above).
    const buf = new OffscreenCanvas(Math.ceil(rect.width), Math.ceil(rect.height));
    const mCtx = buf.getContext('2d');
    mCtx.save();
    mCtx.translate(
      ((maskLayer.x + maskLayer.width / 2) * z) - rect.left,
      ((maskLayer.y + maskLayer.height / 2) * z) - rect.top
    );
    mCtx.rotate(maskLayer.rotation * Math.PI / 180);
    mCtx.scale(maskLayer.flipH ? -1 : 1, maskLayer.flipV ? -1 : 1);
    mCtx.translate(-maskLayer.width / 2 * z, -maskLayer.height / 2 * z);
    mCtx.drawImage(maskLayer._processedCanvas, 0, 0, maskLayer.width * z, maskLayer.height * z);
    // If the mask layer has its own painted mask (e.g. a linked difference
    // layer), restrict the mask effect to the painted-visible area.
    if (maskLayer._maskCanvas) {
      mCtx.globalCompositeOperation = 'destination-in';
      mCtx.drawImage(maskLayer._maskCanvas, 0, 0, maskLayer.width * z, maskLayer.height * z);
    }
    mCtx.restore();
    mCtx.globalCompositeOperation = 'xor';
    mCtx.fillStyle = '#fff';
    mCtx.fillRect(0, 0, buf.width, buf.height);

    if (cacheable) {
      maskLayer._maskAlphaSlice = {
        buf,
        _srcRef: maskLayer._processedCanvas,
        _srcMask: maskLayer._maskCanvas,
        _srcMaskRev: rev,
        _zoomRef: z,
        _boundsLeft: rect.left,
        _boundsTop: rect.top,
      };
    }
    return buf;
  },

  // CSS-pixel document/page dimensions. Geometry and guides must use the
  // actual page size; deriving this from backing store dimensions can drift
  // by rounding at non-1:1 backing scales and clip/exclude a strip at edges.
  _displayDocW() { return this._docSize().w; },
  _displayDocH() { return this._docSize().h; },

  drawMargins() {
    const z = State.zoom;
    dCtx.save();
    dCtx.strokeStyle = '#87CEEB';
    dCtx.lineWidth = 1;
    dCtx.beginPath();
    if (State.spreadView && State.spreadSplitX > 0) {
      const split = State.spreadSplitX * z;
      // Center split line
      dCtx.moveTo(split, 0);
      dCtx.lineTo(split, this._displayDocH());
      // Left page margins
      const m = State.margins;
      const lLeft = m.left * z;
      const lTop = m.top * z;
      const lRight = split - m.right * z;
      const lBottom = this._displayDocH() - m.bottom * z;
      dCtx.rect(lLeft, lTop, lRight - lLeft, lBottom - lTop);
      // Right page margins
      const rLeft = split + m.left * z;
      const rTop = m.top * z;
      const rRight = this._displayDocW() - m.right * z;
      const rBottom = this._displayDocH() - m.bottom * z;
      dCtx.rect(rLeft, rTop, rRight - rLeft, rBottom - rTop);
    } else {
      const m = State.margins;
      const x = m.left * z;
      const y = m.top * z;
      const w = this._displayDocW() - (m.left + m.right) * z;
      const h = this._displayDocH() - (m.top + m.bottom) * z;
      dCtx.rect(x, y, w, h);
    }
    dCtx.stroke();
    dCtx.restore();
  },

  drawGrid() {
    const z = State.zoom;
    const size = State.grid.size * z;
    if (size <= 0) return;
    const W = this._displayDocW(), H = this._displayDocH();
    dCtx.save();
    dCtx.strokeStyle = 'rgba(135, 206, 235, 0.35)';
    dCtx.lineWidth = 1;
    dCtx.beginPath();
    if (State.grid.type === 'isometric') {
      this._drawIsometricGrid(size, W, H);
    } else {
      for (let x = 0; x <= W; x += size) {
        dCtx.moveTo(Math.round(x) + 0.5, 0);
        dCtx.lineTo(Math.round(x) + 0.5, H);
      }
      for (let y = 0; y <= H; y += size) {
        dCtx.moveTo(0, Math.round(y) + 0.5);
        dCtx.lineTo(W, Math.round(y) + 0.5);
      }
    }
    dCtx.stroke();
    dCtx.restore();
  },

  // Optional View → View Vertical/Horizontal Center guidelines. Drawn on the
  // display canvas only (never in exports — ExportEngine composites through
  // drawLayers, not draw()), scaled by zoom so the lines stay fixed to the
  // paper across zoom and pan. Positions come from center-guides.js: the
  // center of the PAGE, and in spread view each page's own center.
  drawCenterGuides() {
    const xs = State.showVerticalCenter
      ? verticalCenterGuideXs(CANVAS_W, State.spreadSplitX)
      : [];
    const ys = State.showHorizontalCenter
      ? horizontalCenterGuideYs(CANVAS_H)
      : [];
    if (xs.length === 0 && ys.length === 0) return;
    const z = State.zoom;
    const W = this._displayDocW(), H = this._displayDocH();
    dCtx.save();
    dCtx.strokeStyle = 'rgba(255, 0, 170, 0.65)';
    dCtx.lineWidth = 1;
    dCtx.setLineDash([8, 5]);
    dCtx.beginPath();
    for (const x of xs) {
      const px = Math.round(x * z) + 0.5;
      dCtx.moveTo(px, 0);
      dCtx.lineTo(px, H);
    }
    for (const y of ys) {
      const py = Math.round(y * z) + 0.5;
      dCtx.moveTo(0, py);
      dCtx.lineTo(W, py);
    }
    dCtx.stroke();
    dCtx.setLineDash([]);
    dCtx.restore();
  },

  _drawIsometricGrid(size, W, H) {
    const diag = Math.sqrt(W * W + H * H) + size;
    const toRad = a => a * Math.PI / 180;
    const families = [0, 60, 120];
    for (const angle of families) {
      const theta = toRad(angle);
      const dx = Math.cos(theta), dy = Math.sin(theta);
      const nx = -dy, ny = dx; // unit normal
      // Perpendicular distance range that covers the rectangle
      const d0 = 0 * nx + 0 * ny;
      const d1 = W * nx + 0 * ny;
      const d2 = 0 * nx + H * ny;
      const d3 = W * nx + H * ny;
      const minD = Math.min(d0, d1, d2, d3);
      const maxD = Math.max(d0, d1, d2, d3);
      const kMin = Math.floor(minD / size) - 1;
      const kMax = Math.ceil(maxD / size) + 1;
      for (let k = kMin; k <= kMax; k++) {
        const c = k * size;
        const cx = c * nx, cy = c * ny;
        dCtx.moveTo(cx - dx * diag, cy - dy * diag);
        dCtx.lineTo(cx + dx * diag, cy + dy * diag);
      }
    }
  },

  // Reset a context bound to the interaction overlay to document
  // coordinates. The overlay backing store can be capped at high zoom, so
  // callers (including preview drawing in events.js) must re-apply this
  // transform rather than assuming a 1:1 identity mapping.
  resetOverlayTransform(ctx) {
    try {
      ctx.setTransform(this._overlayScale, 0, 0, this._overlayScale, 0, 0);
    } catch (_e) {
      return;
    }
    const ow = this._overlaySize?.w ?? overlayCanvas.width;
    const oh = this._overlaySize?.h ?? overlayCanvas.height;
    ctx.clearRect(0, 0, ow, oh);
  },

  // Expand the overlay padding if the selected layer's handles would fall
  // outside the current overlay canvas. Returns true if the overlay was
  // resized (caller should redraw). "Handles for images should not be masked
  // no matter what their position is."
  _ensureOverlayCoversHandles() {
    const layer = selectedLayer();
    if (!layer) return false;
    const z = State.zoom;
    const handles = this.getHandles(layer, z);
    // The multi-selection outline must not be clipped either: its union
    // box competes with the handles for overlay-canvas space.
    const multi = this.selectedMultiBounds();
    const pts = handles.map(h => ({ x: h.x, y: h.y }));
    if (multi) {
      const pad = CANVAS_PAD * z;
      const x0 = multi.x * z + pad, y0 = multi.y * z + pad;
      const x1 = (multi.x + multi.width) * z + pad;
      const y1 = (multi.y + multi.height) * z + pad;
      pts.push({ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x0, y: y1 }, { x: x1, y: y1 });
    }
    const ow = this._overlaySize?.w ?? (overlayCanvas.width / (this._overlayScale || 1));
    const oh = this._overlaySize?.h ?? (overlayCanvas.height / (this._overlayScale || 1));
    const margin = 12; // handle half-size + stroke
    let need = CANVAS_PAD;
    for (const h of pts) {
      if (h.x < margin) need = Math.max(need, CANVAS_PAD + (margin - h.x) / z);
      if (h.y < margin) need = Math.max(need, CANVAS_PAD + (margin - h.y) / z);
      if (h.x > ow - margin) need = Math.max(need, CANVAS_PAD + (h.x - (ow - margin)) / z);
      if (h.y > oh - margin) need = Math.max(need, CANVAS_PAD + (h.y - (oh - margin)) / z);
    }
    if (need <= CANVAS_PAD + 0.5) return false;
    const oldPad = CANVAS_PAD;
    setCanvasPad(need);
    const deltaDoc = CANVAS_PAD - oldPad;
    const delta = deltaDoc * z;
    // Adjust any in-progress interaction state stored in overlay-canvas coords
    // so the coordinate-system shift does not break the active gesture.
    if (delta !== 0) {
      if (State.drag) {
        if (State.drag.startX != null) State.drag.startX += delta;
        if (State.drag.startY != null) State.drag.startY += delta;
        if (State.drag.resizeMeta?.fixedPos) {
          State.drag.resizeMeta.fixedPos.x += delta;
          State.drag.resizeMeta.fixedPos.y += delta;
        }
      }
      if (State.shapeDrag) {
        State.shapeDrag.startX += delta;
        State.shapeDrag.startY += delta;
      }
      if (State.textDrag) {
        State.textDrag.startX += delta;
        State.textDrag.startY += delta;
      }
      if (State.maskShiftAnchor) {
        State.maskShiftAnchor.x += delta;
        State.maskShiftAnchor.y += delta;
      }
    }
    // Recompute overlay geometry at the new pad immediately so drawing and
    // hit-testing use a consistent coordinate space.
    const nOw = Math.round((CANVAS_W + CANVAS_PAD * 2) * z);
    const nOh = Math.round((CANVAS_H + CANVAS_PAD * 2) * z);
    const padPx = Math.round(CANVAS_PAD * z);
    overlayCanvas.style.width = nOw + 'px';
    overlayCanvas.style.height = nOh + 'px';
    overlayCanvas.style.top = -padPx + 'px';
    overlayCanvas.style.left = -padPx + 'px';
    this._overlaySize = { w: nOw, h: nOh };
    const oScale = capScale(nOw, nOh);
    this._overlayScale = oScale;
    const bw = Math.max(1, Math.round(nOw * oScale));
    const bh = Math.max(1, Math.round(nOh * oScale));
    if (overlayCanvas.width !== bw || overlayCanvas.height !== bh) {
      overlayCanvas.width = bw;
      overlayCanvas.height = bh;
    }
    return true;
  },

  drawOverlay() {
    // Ensure the selected image's handles are never clipped by the overlay
    // canvas bounds, regardless of the layer's position.
    if (this._ensureOverlayCoversHandles()) {
      // Pad expanded: backing store resized/cleared, redraw at new coords.
    }
    this.resetOverlayTransform(oCtx);
    const layer = selectedLayer();
    if (!layer) return;
    const z = State.zoom;
    const handles = this.getHandles(layer, z);

    // Dashed selection rect
    oCtx.save();
    this._applyTransform(oCtx, layer, z, true);
    oCtx.strokeStyle = '#0055ff';
    oCtx.lineWidth = 1;
    oCtx.setLineDash([4, 3]);
    oCtx.strokeRect(0, 0, layer.width * z, layer.height * z);
    oCtx.restore();
    oCtx.setLineDash([]);

    // Multi-selection outline: one dashed box around the outermost pixel
    // information of every selected layer. Each layer's transformed
    // rectangle (rotation and flips applied) contributes its corners and
    // the furthest point of each layer defines the outline (hidden
    // layers contribute no pixels, so they are skipped).
    const multi = this.selectedMultiBounds();
    if (multi) {
      const pad = CANVAS_PAD * z;
      oCtx.save();
      oCtx.strokeStyle = '#0055ff';
      oCtx.lineWidth = 1;
      oCtx.setLineDash([4, 3]);
      oCtx.strokeRect(
        multi.x * z + pad, multi.y * z + pad,
        multi.width * z, multi.height * z,
      );
      oCtx.restore();
      oCtx.setLineDash([]);
    }

    // Rotation handle line
    const tmH = handles.find(h => h.id === 'tm');
    const rotH = handles.find(h => h.id === 'rotate');
    if (tmH && rotH) {
      oCtx.beginPath();
      oCtx.moveTo(tmH.x, tmH.y);
      oCtx.lineTo(rotH.x, rotH.y);
      oCtx.strokeStyle = '#0055ff';
      oCtx.lineWidth = 1;
      oCtx.stroke();
    }

    // Handles
    for (const h of handles) {
      oCtx.fillStyle = h.id === 'rotate' ? '#00aaff' : '#fff';
      oCtx.strokeStyle = '#000';
      oCtx.lineWidth = 1.5;
      oCtx.fillRect(h.x - 5, h.y - 5, 10, 10);
      oCtx.strokeRect(h.x - 5, h.y - 5, 10, 10);
    }
  },

  // Union bounding box (doc space) of all multi-selected layers, or null
  // when fewer than two are selected. Hidden layers contribute no pixel
  // information, so they are skipped.
  selectedMultiBounds() {
    if (State.selectedIds.length <= 1) return null;
    const layers = State.selectedIds
      .map(id => State.layers.find(l => l.id === id))
      .filter(l => l && l.visible !== false);
    if (layers.length <= 1) return null;
    return selectionBounds(layers);
  },

  getHandles(layer, z) {
    const { x, y, width: lw, height: lh, rotation, flipH, flipV } = layer;
    const pad = CANVAS_PAD * z;
    const cx = (x + lw / 2) * z + pad, cy = (y + lh / 2) * z + pad;
    const hw = lw / 2 * z, hh = lh / 2 * z;
    const rawPts = [
      { id: 'tl', lx: -hw, ly: -hh },
      { id: 'tm', lx:   0, ly: -hh },
      { id: 'tr', lx:  hw, ly: -hh },
      { id: 'ml', lx: -hw, ly:   0 },
      { id: 'mr', lx:  hw, ly:   0 },
      { id: 'bl', lx: -hw, ly:  hh },
      { id: 'bm', lx:   0, ly:  hh },
      { id: 'br', lx:  hw, ly:  hh },
      { id: 'rotate', lx: 0, ly: -hh - 22 },
    ];
    const angle = rotation * Math.PI / 180;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    return rawPts.map(p => {
      const fx = flipH ? -p.lx : p.lx;
      const fy = flipV ? -p.ly : p.ly;
      return {
        id: p.id,
        x: cx + fx * cos - fy * sin,
        y: cy + fx * sin + fy * cos,
      };
    });
  },

  hitTestHandle(mx, my, layer, tol = 8) {
    for (const h of this.getHandles(layer, State.zoom)) {
      if (Math.abs(mx - h.x) < tol && Math.abs(my - h.y) < tol) return h;
    }
    return null;
  },

  hitTestLayer(mx, my) {
    for (let i = State.layers.length - 1; i >= 0; i--) {
      const l = State.layers[i];
      if (!l.visible || l.locked) continue;
      const local = Transform.toLocal(mx, my, l, State.zoom);
      if (local.x >= 0 && local.x <= l.width && local.y >= 0 && local.y <= l.height) return l;
    }
    return null;
  },
};

/* ─── TRANSFORM MATH ─────────────────────────────────────────────── */
export const Transform = {
  toLocal(mx, my, layer, zoom) {
    const pad = CANVAS_PAD * zoom;
    const cx = (layer.x + layer.width / 2) * zoom + pad;
    const cy = (layer.y + layer.height / 2) * zoom + pad;
    const dx = mx - cx, dy = my - cy;
    const angle = -layer.rotation * Math.PI / 180;
    let rx = dx * Math.cos(angle) - dy * Math.sin(angle);
    let ry = dx * Math.sin(angle) + dy * Math.cos(angle);
    if (layer.flipH) rx = -rx;
    if (layer.flipV) ry = -ry;
    return { x: rx / zoom + layer.width / 2, y: ry / zoom + layer.height / 2 };
  },
};
