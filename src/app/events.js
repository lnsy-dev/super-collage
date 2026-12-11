/* ═══════════════════════════════════════════════════════════════════
   Events & Interaction
   ═══════════════════════════════════════════════════════════════════ */

import { State, selectedLayer } from './state.js';
import { UI, renderGradientBar, refreshGradientEditor, refreshPatternEditor, showKofiToast, populateVariantSelect, openKofiTab } from './ui.js';
import { Renderer, Transform, overlayCanvas } from './renderer.js';
import { MaskEngine } from './mask-engine.js';
import { drawShapePath, rerenderShapeLayer } from './shape-utils.js';
import { LayerManager } from './layer-manager.js';
import { ImageProcessor } from './image-processor.js';
import { undo, redo, pushUndo, snapshotLayer, pushUndoWithMask } from './undo.js';
import { handleAction, applyMargins, applyGrid, updateViewMenuLabels, applyColorManagerChanges, hideColorManagerDialog, addColorManagerRow, showColorManagerDialog, resetColorManagerToDefaults } from './actions.js';
import { CANVAS_W, CANVAS_H, CANVAS_PAD, RISO_COLORS, PAGE_SIZE_DIMS, formatPageSizeLabel } from './constants.js';
import { showProjectDialog, hideProjectDialog, showCreateDialog, hideCreateDialog, _selProjectId, openProject, loadProjectList, updateExportLayoutInfo, updateCompositeLayoutInfo } from './project-manager.js';
import { PageManager } from './page-manager.js';
import { computeViewUnits } from './spread-manager.js';
import { DB } from './db.js';
import { ProjectIO } from './project-io.js';
import { wireSidebars } from './sidebars.js';
import { getPaintGroup, getScaleGroup } from './layer-link-utils.js';
import { TextEditor } from './text-editor.js';
import { TypeSetRenderer } from 'type-set';
import { defaultSepAngles, defaultPosterizeConfig, defaultCmykishConfig, rebuildLayerSepPlates } from './separation-methods.js';
import { isSnapEnabled, snapPageValue, snapOverlayPoint, snapMoveCorrection } from './grid-snap.js';
import { BucketTool, showBucketMixDialog, editMixedPaletteInk } from './color-layer.js';
import { syncTextLayerName } from './layer.js';

/* ─── MULTI-TOUCH POINTER TRACKING ─────────────────────────────────
   Tracks every active pointer on the canvas overlay so we can detect a
   two-finger gesture and pan the viewport instead of manipulating layers. */
const activePointers = new Map();
let _lastPointerDown = null;
let _dragMoved = false;
let panState = null;
// While a multi-touch gesture is active, suppress single-pointer actions until
// every finger has lifted, so a leftover finger after a pan doesn't paint/drag.
let suppressUntilLift = false;

function pointersMidpoint() {
  let sx = 0, sy = 0;
  for (const p of activePointers.values()) { sx += p.x; sy += p.y; }
  const n = activePointers.size || 1;
  return { x: sx / n, y: sy / n };
}

function beginPan() {
  // Abort any in-progress single-pointer interaction — the gesture is a pan.
  State.drag = null;
  State.shapeDrag = null;
  State.lastMaskPt = null;
  State.lastMaskPagePt = null;
  suppressUntilLift = true;
  Renderer.drawOverlay();
  const scroll = document.getElementById('canvas-scroll');
  const mid = pointersMidpoint();
  panState = {
    startMidX: mid.x, startMidY: mid.y,
    startScrollLeft: scroll.scrollLeft,
    startScrollTop: scroll.scrollTop,
  };
}

export function drawShapePreview(x0, y0, x1, y1) {
  Renderer.drawOverlay();
  const ctx = overlayCanvas.getContext('2d');
  const x = Math.min(x0, x1), y = Math.min(y0, y1);
  const w = Math.abs(x1 - x0), h = Math.abs(y1 - y0);
  if (w < 2 || h < 2) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  drawShapePath(ctx, State.tool, w, h, State.shapeSides, State.shapeIsStar, State.shapeStarRatio);
  ctx.strokeStyle = 'rgba(0,120,255,0.85)';
  // Preview is drawn in screen pixels, so use the screen-pixel stroke width.
  ctx.lineWidth = State.shapeMode === 'fill' ? 1.5 : State.shapeStrokeWidth;
  ctx.setLineDash([4, 3]);
  ctx.stroke();
  ctx.restore();
}

export function getCanvasXY(e) {
  const rect = overlayCanvas.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

/* ─── ZOOM TOOL ────────────────────────────────────────────────────
   Zooms in (or, with Shift, out) around the clicked point: the page-space
   point under the cursor stays under the cursor after the zoom. */
const ZOOM_TOOL_STEP = 1.25; // matches the zoom-in/out buttons
const ZOOM_TOOL_MIN = 0.04, ZOOM_TOOL_MAX = 2;

function zoomAtClick(e, x, y, direction) {
  const scroll = document.getElementById('canvas-scroll');
  const oldZoom = State.zoom;
  const newZoom = direction === 'out'
    ? Math.max(ZOOM_TOOL_MIN, oldZoom / ZOOM_TOOL_STEP)
    : Math.min(ZOOM_TOOL_MAX, oldZoom * ZOOM_TOOL_STEP);
  if (newZoom === oldZoom) return;

  // Page-space point under the click (overlay origin = canvas minus CANVAS_PAD).
  const pageX = x / oldZoom - CANVAS_PAD;
  const pageY = y / oldZoom - CANVAS_PAD;
  // Click position within the scroll container's viewport.
  const sRect = scroll.getBoundingClientRect();
  const vx = e.clientX - sRect.left;
  const vy = e.clientY - sRect.top;

  State.zoom = newZoom;
  Renderer.resize();
  UI.refreshZoom();

  // Keep the page point under the cursor: measure where the wrapper landed
  // after the resize (margin:auto centers it when content is smaller than the
  // viewport), convert the point to scroll-content coordinates, then scroll so
  // it sits back at the same viewport position. The wrapper origin is page
  // point (0, 0), so the point's wrapper-relative position is (pageX, pageY) * zoom.
  const wRect = document.getElementById('canvas-wrapper').getBoundingClientRect();
  const contentX = (wRect.left - sRect.left) + scroll.scrollLeft + pageX * newZoom;
  const contentY = (wRect.top  - sRect.top)  + scroll.scrollTop  + pageY * newZoom;
  scroll.scrollLeft = Math.max(0, Math.min(contentX - vx, scroll.scrollWidth  - scroll.clientWidth));
  scroll.scrollTop  = Math.max(0, Math.min(contentY - vy, scroll.scrollHeight - scroll.clientHeight));
}

// Returns snapshots of all selected layers except the primary one.
export function getExtraSnaps(primaryId) {
  return State.selectedIds
    .filter(id => id !== primaryId)
    .map(id => {
      const l = State.layers.find(x => x.id === id);
      return l ? {
        id: l.id, x: l.x, y: l.y, width: l.width, height: l.height, rotation: l.rotation,
        // Text metrics are snapshotted too: a resize must scale the type
        // from its size at drag start, not from a size that keeps moving.
        textFontSize: l.textFontSize, textLetterSpacing: l.textLetterSpacing,
      } : null;
    })
    .filter(Boolean);
}

// Returns snapshots of everything that must scale with the primary layer
// (excluding selected layers): its full link chain, the chain's image-mask
// layers, and any layers linked to those masks (diff copies).
function getLinkedSnaps(primaryId) {
  const primary = State.layers.find(l => l.id === primaryId);
  if (!primary) return [];
  return getScaleGroup(primary)
    .filter(l => !State.selectedIds.includes(l.id))
    .map(l => ({
      id: l.id, x: l.x, y: l.y, width: l.width, height: l.height, rotation: l.rotation,
      textFontSize: l.textFontSize, textLetterSpacing: l.textLetterSpacing,
    }));
}

/* ─── RESIZE HANDLE MATH ───────────────────────────────────────────
   Resize drags are interpreted in the layer's own (rotated/flipped)
   axes so the layer grows in the direction the user pulls, not along
   the original unrotated orientation. */

const FIXED_HANDLE = { tl: 'br', tr: 'bl', bl: 'tr', br: 'tl', tm: 'bm', bm: 'tm', ml: 'mr', mr: 'ml' };
const HANDLE_SIGN = {
  tl: [-1, -1], tm: [0, -1], tr: [1, -1],
  ml: [-1,  0],              mr: [1,  0],
  bl: [-1,  1], bm: [0,  1], br: [1,  1],
};

function overlayToPage(sx, sy, zoom) {
  return { x: sx / zoom - CANVAS_PAD, y: sy / zoom - CANVAS_PAD };
}

function buildResizeMeta(layer, handleId, startX, startY, zoom) {
  const handles = Renderer.getHandles(layer, zoom);
  const handlePos = handles.find(h => h.id === handleId);
  const fixedPos = handles.find(h => h.id === FIXED_HANDLE[handleId]);
  const rad = layer.rotation * Math.PI / 180;
  return {
    handleId,
    fixedPos,
    offsetX: startX - (handlePos ? handlePos.x : startX),
    offsetY: startY - (handlePos ? handlePos.y : startY),
    cos: Math.cos(rad),
    sin: Math.sin(rad),
    fh: layer.flipH ? -1 : 1,
    fv: layer.flipV ? -1 : 1,
  };
}

function applyResize(layer, snap, meta, pointerX, pointerY, zoom) {
  const { fixedPos, offsetX, offsetY, handleId, cos, sin, fh, fv } = meta;
  let effX = pointerX - offsetX;
  let effY = pointerY - offsetY;

  const isCorner = ['tl', 'tr', 'bl', 'br'].includes(handleId);
  const snapOn = isSnapEnabled(State.showGrid, State.grid)
    && !layer.rotation && !layer.flipH && !layer.flipV;

  // Edge handles: snap the dragged handle to the nearest grid intersection —
  // the handle sits exactly on the moving edge, so that edge lands on a
  // drawn grid line.
  // Corner handles skip the pointer snap: their aspect-locked scale is driven
  // by ONE axis, so snapping both pointer axes would leave the other edge
  // off-grid. Instead the driven dimension is snapped after the aspect math.
  if (snapOn && !isCorner) {
    ({ x: effX, y: effY } = snapOverlayPoint(effX, effY, zoom, State.grid.size, true));
  }

  // Vector from the stationary opposite edge/corner to the dragged handle.
  const dsx = effX - fixedPos.x;
  const dsy = effY - fixedPos.y;

  // Inverse of the layer's rotate+flip transform, mapping a screen-space
  // vector into raw (unrotated, pre-flip) local layer coordinates.
  const rawDx = (fh * (dsx * cos + dsy * sin)) / zoom;
  const rawDy = (fv * (-dsx * sin + dsy * cos)) / zoom;

  let newW = snap.width;
  let newH = snap.height;

  if (['tl', 'tr', 'bl', 'br'].includes(handleId)) {
    // Corner handles preserve aspect ratio, driven by the larger local axis.
    const [sx, sy] = HANDLE_SIGN[handleId];
    const cX = rawDx / (sx * snap.width);
    const cY = rawDy / (sy * snap.height);
    const drivenIsW = Math.abs(cX) >= Math.abs(cY);
    let s = drivenIsW ? cX : cY;
    // With the grid visible (unrotated, unflipped layers), snap the DRIVEN
    // dimension to a grid multiple so its moving edge lands on a drawn grid
    // line; the other edge follows the locked aspect ratio from the same
    // scale, so the shape stays similar.
    if (snapOn) {
      const g = State.grid.size;
      const base = drivenIsW ? snap.width : snap.height;
      const dim = Math.max(10, s * base);
      s = Math.max(10, snapPageValue(dim, g)) / base;
    }
    newW = Math.max(10, s * snap.width);
    newH = Math.max(10, s * snap.height);
  } else {
    // Edge handles: free resize along the dragged local axis.
    if (handleId === 'mr') newW = Math.max(10, rawDx);
    else if (handleId === 'ml') newW = Math.max(10, -rawDx);
    else if (handleId === 'bm') newH = Math.max(10, rawDy);
    else if (handleId === 'tm') newH = Math.max(10, -rawDy);
  }

  // Keep the fixed edge/corner stationary on screen while the size changes.
  const [fx, fy] = HANDLE_SIGN[FIXED_HANDLE[handleId]];
  const newCxScreen = fixedPos.x - zoom * ((fx * newW / 2) * cos * fh - (fy * newH / 2) * sin * fv);
  const newCyScreen = fixedPos.y - zoom * ((fx * newW / 2) * sin * fh + (fy * newH / 2) * cos * fv);

  const center = overlayToPage(newCxScreen, newCyScreen, zoom);
  layer.x = center.x - newW / 2;
  layer.y = center.y - newH / 2;
  layer.width = newW;
  layer.height = newH;
}

/* ─── TEXT RESIZE SCALING ───────────────────────────────────────
   Text layers are re-rasterized from their font metrics once a resize
   commits, so the font has to scale along with the block — otherwise
   the type snaps back to its old size inside the enlarged box (the
   stretched preview during the drag then a jump on release).

   The uniform font scale is sqrt(sx·sy): for the aspect-preserving
   corner handles it is exactly the block's own scale, and for edge
   handles it is the scale whose *area* matches the block's, which
   leaves wrapped paragraph text exactly filling the resized box.

   `base` is the snapshot the resize started from, so pointermove can
   re-apply the scale every event without compounding it. */
const MIN_TEXT_FONT_SIZE = 8; // matches the properties-panel size input

function scaleTextMetrics(layer, base, sx, sy) {
  if (!layer || !layer.isText) return;
  if (!(sx > 0) || !(sy > 0)) return;
  const k = Math.sqrt(sx * sy);
  if (Math.abs(k - 1) < 1e-9) return;
  const baseSize = base && Number.isFinite(base.textFontSize)
    ? base.textFontSize : layer.textFontSize;
  const baseSpacing = base && Number.isFinite(base.textLetterSpacing)
    ? base.textLetterSpacing : layer.textLetterSpacing;
  layer.textFontSize = Math.max(MIN_TEXT_FONT_SIZE, baseSize * k);
  layer.textLetterSpacing = baseSpacing * k;
  // The font changed: drop the base-render caches so the commit-time
  // re-render actually re-shapes the type (box dimensions alone may not
  // change enough to invalidate them).
  layer._originalCanvas = null;
  layer._exportOriginalCanvas = null;
}

/**
 * Grow a just-resized text box so it never clips the (re)scaled type.
 * Grow-only: the dragged size is the floor, so the box can never snap
 * back below what the user just dragged. Point type ('line') also hugs
 * its single line horizontally — it is measured unwrapped, and the same
 * measurement sets a width the renderer will not wrap at.
 */
async function refitTextLayer(layer) {
  if (!layer || !layer.isText) return;
  try {
    const renderer = new TypeSetRenderer({
      fontBase: './vendor/type-set/fonts/',
      fontFamily: layer.textFontFamily,
      fontSize: layer.textFontSize,
      fontWeight: layer.textFontWeight,
      fontStyle: layer.textFontStyle,
      perCharItalic: layer.textFontStyle === 'italic'
        ? new Set(layer.text.split('').map((_c, i) => i))
        : undefined,
      letterSpacing: layer.textLetterSpacing,
      lineHeight: layer.textLineHeight,
      // Line mode measures the raw run width, so ignore alignment here —
      // right/center offsets would land glyphs at a huge x with measureW.
      textAlign: layer.textMode === 'line' ? 'left' : layer.textAlign,
      text: layer.text,
      color: '#000000',
      useLigatures: true,
      useKerning: true,
      useHyphenation: false,
    });
    await renderer.loadFonts();
    const measureW = layer.textMode === 'line' ? 1e9 : Math.max(1, layer.naturalWidth);
    const { glyphs } = await renderer.shapeAndLayout(measureW);
    let lastBaseline = -Infinity;
    let maxX = 0;
    for (const g of glyphs) {
      if (g.char === '\n') continue;
      lastBaseline = Math.max(lastBaseline, g.y);
      maxX = Math.max(maxX, g.x + g.advanceWidth + g.spacingOffset);
    }
    if (!Number.isFinite(lastBaseline)) return; // empty text: nothing to clip
    let changed = false;
    const needH = Math.ceil(lastBaseline + layer.textFontSize * 0.35);
    if (needH > layer.height) {
      layer.height = needH;
      layer.setNaturalSize(layer.width, layer.height);
      changed = true;
    }
    if (layer.textMode === 'line') {
      const needW = Math.ceil(maxX + layer.textFontSize * 0.05);
      if (needW > layer.width) {
        layer.width = needW;
        layer.setNaturalSize(layer.width, layer.height);
        changed = true;
      }
    }
    if (changed) {
      layer._originalCanvas = null;
      layer._exportOriginalCanvas = null;
      layer._dirty = true;
    }
  } catch (_e) { /* keep the dragged size if layout measurement fails */ }
}

async function onPointerDown(e) {
  e.preventDefault();
  // A primary pointer means no other pointers are physically down, so any
  // leftover multi-touch state is stale (e.g. a pointerup/pointercancel was
  // missed after a drag, or pointer capture was lost). Reset it here so a lost
  // event can't permanently wedge selection/dragging until a page reload.
  if (e.isPrimary) {
    activePointers.clear();
    panState = null;
    suppressUntilLift = false;
  }
  overlayCanvas.setPointerCapture(e.pointerId);
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  // Second finger down → switch to two-finger viewport panning.
  if (activePointers.size >= 2) {
    beginPan();
    return;
  }

  const { x, y } = getCanvasXY(e);
  const layer = selectedLayer();

  // Clicking anywhere on the canvas while editing text commits the edit.
  if (TextEditor.active()) {
    await TextEditor.commit();
  }

  // Manual double-click detection. Firefox suppresses the native `dblclick`
  // event when preventDefault() is called on pointerdown (above), so the
  // native listener never fired there. Timing-based detection works in
  // every browser.
  const now = Date.now();
  const last = _lastPointerDown;
  const isDouble =
    !!last &&
    now - last.time < 600 &&
    Math.hypot(x - last.x, y - last.y) < 8;
  if (isDouble) {
    _lastPointerDown = null;
    if (State.tool === 'paint-bucket') {
      BucketTool.onDoubleClick();
      return;
    }
    const hit = Renderer.hitTestLayer(x, y);
    if (hit && hit.isText && !hit.locked) {
      State.selectedId = hit.id;
      State.selectedIds = [hit.id];
      UI.refreshLayerList();
      UI.refreshProperties();
      await TextEditor.beginEdit(hit);
      return;
    }
  }
  _lastPointerDown = { time: now, x, y };
  _dragMoved = false;

  if (State.tool.startsWith('shape-')) {
    // Anchor the shape's first corner on a grid intersection so both its
    // origin and far corner land on grid lines while the grid is visible.
    const s = snapOverlayPoint(x, y, State.zoom, State.grid.size,
      isSnapEnabled(State.showGrid, State.grid));
    State.shapeDrag = { startX: s.x, startY: s.y };
    return;
  }

  // Zoom tool: click zooms in, Shift+click zooms out, both around the click.
  if (State.tool === 'zoom') {
    zoomAtClick(e, x, y, e.shiftKey ? 'out' : 'in');
    return;
  }

  // Eyedropper: sample the composite color under the cursor and set the
  // bucket's ink mix to the best simulated mix for it, then hand the
  // user straight back to the fill bucket.
  if (State.tool === 'eyedropper') {
    const page = overlayToPage(x, y, State.zoom);
    BucketTool.pickInk(page.x, page.y).then(() => UI.setTool('paint-bucket'));
    return;
  }
  // Paint bucket (Color Layer): click floods the region under the cursor.
  // The module debounces the fill so the second click of a double-click
  // can promote the gesture to a fill-the-entire-layer instead.
  if (State.tool === 'paint-bucket') {
    const page = overlayToPage(x, y, State.zoom);
    BucketTool.onPointerDown(page.x, page.y);
    return;
  }

  // Type tool: clicking directly on an existing text layer edits it
  // (Adobe Type-tool behavior); clicking empty canvas creates new text.
  if (State.tool === 'text-line') {
    const hit = Renderer.hitTestLayer(x, y);
    if (hit && hit.isText && !hit.locked) {
      State.selectedId = hit.id;
      State.selectedIds = [hit.id];
      UI.refreshLayerList();
      UI.refreshProperties();
      TextEditor.beginEdit(hit);
      return;
    }
    // Place a new single line of text at the click point.
    const s = snapOverlayPoint(x, y, State.zoom, State.grid.size,
      isSnapEnabled(State.showGrid, State.grid));
    State.textDrag = { startX: s.x, startY: s.y };
    return;
  }

  if (State.tool === 'mask-draw' || State.tool === 'mask-erase') {
    if (!layer) return;
    const isErasing = State.tool === 'mask-erase';
    // Mark the brush stroke active: the renderer switches its per-frame
    // mask composite rebuilds to viewport-slice caches for the length of
    // the stroke (ended in onPointerUp — endBrushStroke).
    Renderer.beginBrushStroke();
    // Shift-drag draws a straight line snapped to a 45° multiple: the
    // anchor is the stroke's start point (cleared again in onPointerUp).
    State.maskShiftAnchor = e.shiftKey ? { x, y } : null;
    const group = getPaintGroup(layer);
    for (const l of group) pushUndoWithMask(l);
    for (const l of group) {
      const local = Transform.toLocal(x, y, l, State.zoom);
      const lx = local.x * (l.naturalWidth / l.width);
      const ly = local.y * (l.naturalHeight / l.height);
      // Brush size is in screen pixels; convert to natural pixels for painting.
      const naturalRadius = (State.brushSize / 2) / State.zoom * (l.naturalWidth / l.width);
      MaskEngine._paint(l, lx, ly, naturalRadius, isErasing);
    }
    State.lastMaskPagePt = overlayToPage(x, y, State.zoom);
    Renderer.schedule();
    return;
  }

  if (layer && !layer.locked) {
    // Coarse pointers (finger) need a larger handle hit area than a mouse.
    const tol = e.pointerType === 'touch' ? 16 : (e.pointerType === 'pen' ? 11 : 8);
    const handle = Renderer.hitTestHandle(x, y, layer, tol);
    if (handle) {
      pushUndo(snapshotLayer(layer));
      // Linked layers transform together with the primary layer; selected
      // siblings scale along with it too, about the group anchor (see the
      // resize branch).
      const extraSnaps = [...getExtraSnaps(layer.id), ...getLinkedSnaps(layer.id)];
      extraSnaps.forEach(es => {
        const el = State.layers.find(l => l.id === es.id);
        if (el) pushUndo(snapshotLayer(el));
      });
      const dragState = {
        type: handle.id === 'rotate' ? 'rotate' : 'resize',
        handleId: handle.id,
        startX: x, startY: y,
        layerSnap: { ...layer },
        extraSnaps,
      };
      if (dragState.type === 'resize') {
        dragState.resizeMeta = buildResizeMeta(layer, handle.id, x, y, State.zoom);
        // Image-mask layers of the group must scale along with it, or every
        // resize would knock the mask out of alignment with its base. They
        // are kept out of extraSnaps so plain moves still behave as before.
        const maskLayers = getScaleGroup(layer)
          .filter(m => !extraSnaps.some(es => es.id === m.id));
        dragState.maskSnaps = maskLayers.map(m => ({
          id: m.id, x: m.x, y: m.y, width: m.width, height: m.height, rotation: m.rotation,
          textFontSize: m.textFontSize, textLetterSpacing: m.textLetterSpacing,
        }));
        dragState.maskSnaps.forEach(es => {
          const el = State.layers.find(l => l.id === es.id);
          if (el) pushUndo(snapshotLayer(el));
        });
      }
      if (handle.id === 'rotate') {
        // Pointer coordinates are overlay-relative (origin at the padded
        // canvas edge), so the rotation pivot must include CANVAS_PAD too —
        // otherwise the measured angle is distorted and the layer snaps to a
        // wrong rotation on the first pointer move.
        const cx = (layer.x + layer.width / 2 + CANVAS_PAD) * State.zoom;
        const cy = (layer.y + layer.height / 2 + CANVAS_PAD) * State.zoom;
        dragState.startAngle = Math.atan2(y - cy, x - cx) * 180 / Math.PI + 90;
        dragState.extraSnapRotations = extraSnaps.map(es => es.rotation);
      }
      State.drag = dragState;
      return;
    }
  }

  const hit = Renderer.hitTestLayer(x, y);
  if (hit) {
    if (e.shiftKey) {
      const idx = State.selectedIds.indexOf(hit.id);
      if (idx === -1) {
        State.selectedIds.push(hit.id);
        State.selectedId = hit.id;
      } else {
        State.selectedIds.splice(idx, 1);
        State.selectedId = State.selectedIds[State.selectedIds.length - 1] || null;
      }
    } else if (!State.selectedIds.includes(hit.id)) {
      // A plain press on a layer outside the selection re-selects it alone.
      State.selectedId = hit.id;
      State.selectedIds = [hit.id];
    } else if (State.selectedId !== hit.id) {
      // A plain press on an already-selected member keeps the multi-selection
      // (so a subsequent click-drag or handle resize transforms them all
      // together) and promotes the pressed layer to primary.
      State.selectedId = hit.id;
    }
    // Only start a drag if the hit layer is still selected after toggle/select.
    if (State.selectedIds.includes(hit.id)) {
      pushUndo(snapshotLayer(hit));
      const extraSnaps = [...getExtraSnaps(hit.id), ...getLinkedSnaps(hit.id)];
      extraSnaps.forEach(es => {
        const el = State.layers.find(l => l.id === es.id);
        if (el) pushUndo(snapshotLayer(el));
      });
      State.drag = { type: 'move', startX: x, startY: y, layerSnap: { x: hit.x, y: hit.y }, extraSnaps };
    }
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.drawOverlay();
  } else {
    State.selectedId = null;
    State.selectedIds = [];
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.drawOverlay();
  }
}

function onPointerMove(e) {
  if (activePointers.has(e.pointerId)) {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }

  // Two-finger pan: scroll the viewport by the midpoint delta.
  if (panState) {
    const scroll = document.getElementById('canvas-scroll');
    const mid = pointersMidpoint();
    scroll.scrollLeft = panState.startScrollLeft - (mid.x - panState.startMidX);
    scroll.scrollTop  = panState.startScrollTop  - (mid.y - panState.startMidY);
    return;
  }

  // A multi-touch gesture is winding down — ignore the leftover finger.
  if (suppressUntilLift) return;

  const { x, y } = getCanvasXY(e);
  document.getElementById('status-pos').textContent =
    Math.round(x / State.zoom - CANVAS_PAD) + ', ' + Math.round(y / State.zoom - CANVAS_PAD);

  if (State.tool === 'mask-draw' || State.tool === 'mask-erase') {
    const wrapperRect = document.getElementById('canvas-wrapper').getBoundingClientRect();
    const bc = document.getElementById('brush-cursor');
    bc.style.left = (e.clientX - wrapperRect.left) + 'px';
    bc.style.top  = (e.clientY - wrapperRect.top)  + 'px';
  }

  if (State.shapeDrag && (e.buttons & 1)) {
    const s = snapOverlayPoint(x, y, State.zoom, State.grid.size,
      isSnapEnabled(State.showGrid, State.grid));
    drawShapePreview(State.shapeDrag.startX, State.shapeDrag.startY, s.x, s.y);
    return;
  }

  if (State.textDrag && (e.buttons & 1)) {
    // Reuse a dashed preview for the text box being dragged out.
    const s = snapOverlayPoint(x, y, State.zoom, State.grid.size,
      isSnapEnabled(State.showGrid, State.grid));
    const ctx = overlayCanvas.getContext('2d');
    Renderer.resetOverlayTransform(ctx);
    ctx.save();
    ctx.translate(Math.min(State.textDrag.startX, s.x), Math.min(State.textDrag.startY, s.y));
    ctx.strokeStyle = '#0055ff';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(0, 0, Math.abs(s.x - State.textDrag.startX), Math.abs(s.y - State.textDrag.startY));
    ctx.restore();
    ctx.setLineDash([]);
    return;
  }

  if ((State.tool === 'mask-draw' || State.tool === 'mask-erase') && (e.buttons & 1)) {
    const layer = selectedLayer();
    if (!layer) return;
    const isErasing = State.tool === 'mask-erase';
    // Shift while stroking draws a straight line locked to a 45° angle:
    // the pointer is re-anchored onto the stroke's start point (or, when
    // shift is pressed mid-stroke, onto the most recent dab point) and
    // constrained to one of the 8 snap directions from that anchor.
    // A shift-free stroke is unchanged.
    let tx = x, ty = y;
    if (e.shiftKey && !State.maskShiftAnchor) {
      // Shift pressed mid-stroke (anchor not yet set): anchor at the last dab.
      State.maskShiftAnchor = State.lastMaskPagePt
        ? { x: (State.lastMaskPagePt.x + CANVAS_PAD) * State.zoom,
            y: (State.lastMaskPagePt.y + CANVAS_PAD) * State.zoom }
        : { x, y };
    }
    if (e.shiftKey) {
      const anchor = State.maskShiftAnchor;
      const dx = x - anchor.x, dy = y - anchor.y;
      const len = Math.hypot(dx, dy);
      if (len > 0.5) {
        const oct = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        tx = anchor.x + Math.cos(oct) * len;
        ty = anchor.y + Math.sin(oct) * len;
      }
    } else if (State.maskShiftAnchor) {
      State.maskShiftAnchor = null; // shift released: back to a free stroke
    }
    const group = getPaintGroup(layer);
    for (const l of group) {
      const local = Transform.toLocal(tx, ty, l, State.zoom);
      const lx = local.x * (l.naturalWidth / l.width);
      const ly = local.y * (l.naturalHeight / l.height);
      // Brush size is in screen pixels; convert to natural pixels for painting.
      const naturalRadius = (State.brushSize / 2) / State.zoom * (l.naturalWidth / l.width);
      if (State.lastMaskPagePt) {
        const prevX = (State.lastMaskPagePt.x + CANVAS_PAD) * State.zoom;
        const prevY = (State.lastMaskPagePt.y + CANVAS_PAD) * State.zoom;
        const prevLocal = Transform.toLocal(prevX, prevY, l, State.zoom);
        const plx = prevLocal.x * (l.naturalWidth / l.width);
        const ply = prevLocal.y * (l.naturalHeight / l.height);
        MaskEngine.paintStroke(l, plx, ply, lx, ly, naturalRadius, isErasing);
      } else {
        MaskEngine._paint(l, lx, ly, naturalRadius, isErasing);
      }
    }
    State.lastMaskPagePt = overlayToPage(tx, ty, State.zoom);
    Renderer.schedule();
    return;
  }

  if (!State.drag) return;
  if (!_dragMoved) {
    const _dx = x - State.drag.startX, _dy = y - State.drag.startY;
    if (Math.hypot(_dx, _dy) > 4) _dragMoved = true;
  }
  const layer = selectedLayer();
  if (!layer) return;
  const z = State.zoom;
  const dx = x - State.drag.startX;
  const dy = y - State.drag.startY;
  const snap = State.drag.layerSnap;

  if (State.drag.type === 'move') {
    let px = dx / z;
    let py = dy / z;
    // When the grid is visible, snap the dragged layer's top-left corner to
    // the nearest grid intersection. The same correction moves the rest of
    // the selection so multi-selects stay rigid.
    const sc = snapMoveCorrection(snap.x + px, snap.y + py, State.grid.size,
      isSnapEnabled(State.showGrid, State.grid));
    px += sc.dx;
    py += sc.dy;
    layer.x = snap.x + px;
    layer.y = snap.y + py;
    // Move all other selected layers by the same delta
    for (const es of (State.drag.extraSnaps || [])) {
      const el = State.layers.find(l => l.id === es.id);
      if (el) { el.x = es.x + px; el.y = es.y + py; }
    }
  } else if (State.drag.type === 'rotate') {
    // Same padded pivot as the drag start (see onPointerDown).
    const cx = (layer.x + layer.width / 2 + CANVAS_PAD) * z;
    const cy = (layer.y + layer.height / 2 + CANVAS_PAD) * z;
    const angle = Math.atan2(y - cy, x - cx) * 180 / Math.PI + 90;
    layer.rotation = e.shiftKey ? Math.round(angle / 15) * 15 : angle;
    // Apply the same rotation delta to all other selected layers
    const rotDelta = angle - (State.drag.startAngle || 0);
    const extraRotations = State.drag.extraSnapRotations || [];
    (State.drag.extraSnaps || []).forEach((es, i) => {
      const el = State.layers.find(l => l.id === es.id);
      if (!el) return;
      const newRot = (extraRotations[i] ?? es.rotation) + rotDelta;
      el.rotation = e.shiftKey ? Math.round(newRot / 15) * 15 : newRot;
    });
  } else if (State.drag.type === 'resize') {
    applyResize(layer, snap, State.drag.resizeMeta, x, y, z);
    if (layer.isText) {
      layer.setNaturalSize(layer.width, layer.height);
    }
    // Multi-selected layers follow the primary's own motion: same scale
    // factor and the same position delta.
    const scaleX = layer.width / snap.width;
    const scaleY = layer.height / snap.height;
    // Text layers scale the font with the block, whether point type or a
    // paragraph box — the type follows the block instead of reflowing.
    if (layer.isText) {
      scaleTextMetrics(layer, snap, scaleX, scaleY);
    }
    // Every other layer in the gesture — selected siblings, linked layers and
    // the group's image masks — scales about the same stationary anchor (the
    // primary's fixed corner), so the group's relative arrangement matches the
    // scaled image exactly, instead of members keeping their offset to the
    // primary's own top-left while scaling about themselves.
    const anchor = overlayToPage(State.drag.resizeMeta.fixedPos.x, State.drag.resizeMeta.fixedPos.y, z);
    const groupEs = [...(State.drag.extraSnaps || []), ...(State.drag.maskSnaps || [])];
    for (const es of groupEs) {
      const el = State.layers.find(l => l.id === es.id);
      if (!el) continue;
      el.width  = Math.max(10, es.width  * scaleX);
      el.height = Math.max(10, es.height * scaleY);
      el.x = anchor.x + scaleX * (es.x + es.width / 2 - anchor.x) - el.width / 2;
      el.y = anchor.y + scaleY * (es.y + es.height / 2 - anchor.y) - el.height / 2;
      if (el.isText) {
        el.setNaturalSize(el.width, el.height);
        scaleTextMetrics(el, es, scaleX, scaleY);
      }
    }
  }

  if (State.drag) {
    refreshPropertiesThrottled();
    Renderer.schedule();
  }
}

/* ─── DRAG PROPERTY-PANEL COALESCING ──────────────────────────────
   During a drag, every pointermove used to run a full properties-panel
   refresh (dozens of DOM writes × pointer event rate). Coalesce to at
   most one refresh per animation frame — rendering is scheduled in the
   same frame, so the panel can never be more than one frame behind. */
let propsRefreshQueued = false;
function refreshPropertiesThrottled() {
  if (propsRefreshQueued) return;
  propsRefreshQueued = true;
  requestAnimationFrame(() => {
    propsRefreshQueued = false;
    UI.refreshProperties();
  });
}

async function onPointerUp(e) {
  activePointers.delete(e.pointerId);
  if (activePointers.size === 0) suppressUntilLift = false;

  // Any pointer session ending ends a brush stroke: no-op when none is
  // active (e.g. a select-drag), and safe if the tool changed mid-stroke.
  Renderer.endBrushStroke();

  // End (or step down from) a two-finger pan.
  if (panState) {
    if (activePointers.size < 2) panState = null;
    return;
  }

  if (State.shapeDrag) {
    const { x, y } = getCanvasXY(e);
    const s = snapOverlayPoint(x, y, State.zoom, State.grid.size,
      isSnapEnabled(State.showGrid, State.grid));
    const { startX, startY } = State.shapeDrag;
    State.shapeDrag = null;
    Renderer.drawOverlay();
    const sw = Math.abs(s.x - startX), sh = Math.abs(s.y - startY);
    if (sw >= 4 && sh >= 4) {
      const cx = Math.round(Math.min(startX, s.x) / State.zoom - CANVAS_PAD);
      const cy = Math.round(Math.min(startY, s.y) / State.zoom - CANVAS_PAD);
      const cw = Math.max(1, Math.round(sw / State.zoom));
      const ch = Math.max(1, Math.round(sh / State.zoom));
      const shapeProps = {
        shapeHasFill: State.shapeMode !== 'outline',
        shapeHasStroke: State.shapeMode === 'outline',
        // Tool width is a screen-pixel setting; convert to document pixels
        // once here so the printed border never depends on the zoom level.
        shapeStrokeWidth: Math.max(1, State.shapeStrokeWidth / State.zoom),
        shapeSides: State.shapeSides,
        shapeIsStar: State.shapeIsStar,
        shapeStarRatio: State.shapeStarRatio,
      };
      await LayerManager.addShape(shapeProps, cx, cy, cw, ch);
      UI.setTool('select');
    }
    return;
  }
  if (State.textDrag) {
    const { x, y } = getCanvasXY(e);
    const s = snapOverlayPoint(x, y, State.zoom, State.grid.size,
      isSnapEnabled(State.showGrid, State.grid));
    const { startX } = State.textDrag;
    State.textDrag = null;
    Renderer.drawOverlay();
    // Click: place a single line of text at the click point.
    let cx = Math.max(0, Math.min(Math.round(startX / State.zoom - CANVAS_PAD), CANVAS_W - 200));
    let cy = Math.max(0, Math.min(Math.round(s.y / State.zoom - CANVAS_PAD), CANVAS_H - 100));
    const cw = Math.min(CANVAS_W - cx, 1600);
    const ch = 150;
    const newLayer = await LayerManager.addText('', cx, cy, cw, ch, { textMode: 'line' });
    UI.setTool('select');
    await TextEditor.beginEdit(newLayer, { isNew: true });
    return;
  }
  if (State.tool === 'mask-draw' || State.tool === 'mask-erase') {
    State.lastMaskPt = null;
    State.lastMaskPagePt = null;
    State.maskShiftAnchor = null;
    const layer = selectedLayer();
    if (layer) {
      const group = getPaintGroup(layer);
      for (const l of group) {
        if (l._maskCanvas && (e.type !== 'pointerleave' || e.buttons === 0)) DB.saveMask(l);
      }
    }
    return;
  }
  if (State.drag) {
    const layer = selectedLayer();
    if (State.drag.type === 'resize') {
      // Re-render text layers only after the user releases the handle,
      // keeping drag interactions fast on large pages. The font already
      // scaled with the block during the drag; now sync the natural size,
      // give the box room for the scaled type (it can need more space than
      // the dragged box), then re-render.
      const textLayers = [];
      const addTextLayer = l => { if (l && l.isText && !textLayers.includes(l)) textLayers.push(l); };
      addTextLayer(layer);
      for (const es of (State.drag.extraSnaps || [])) addTextLayer(State.layers.find(l => l.id === es.id));
      for (const es of (State.drag.maskSnaps || [])) addTextLayer(State.layers.find(l => l.id === es.id));
      for (const tl of textLayers) {
        tl.setNaturalSize(tl.width, tl.height);
      }
      await Promise.all(textLayers.map(tl => refitTextLayer(tl)));
      for (const tl of textLayers) {
        tl.setNaturalSize(tl.width, tl.height);
        tl._dirty = true;
      }
    }
    if (layer) DB.saveLayer(layer);
    for (const es of (State.drag.extraSnaps || [])) {
      const el = State.layers.find(l => l.id === es.id);
      if (el) DB.saveLayer(el);
    }
    for (const es of (State.drag.maskSnaps || [])) {
      const el = State.layers.find(l => l.id === es.id);
      if (el) DB.saveLayer(el);
    }
    if (State.drag.type === 'resize') {
      Renderer.schedule();
    }
  }
  if (_dragMoved) _lastPointerDown = null;
  State.drag = null;
}

export function wireControls() {
  // Re-render when user scrolls so viewport culling re-evaluates
  document.getElementById('canvas-scroll').addEventListener('scroll', () => Renderer.schedule(), { passive: true });

  // Canvas pointer events
  overlayCanvas.addEventListener('pointerdown', onPointerDown);
  overlayCanvas.addEventListener('pointermove', onPointerMove);
  overlayCanvas.addEventListener('pointerup',   onPointerUp);
  overlayCanvas.addEventListener('pointercancel', onPointerUp);
  overlayCanvas.addEventListener('pointerleave', e => { if (!(e.buttons & 1)) onPointerUp(e); });

  // Double-click handling is done manually in onPointerDown (see above):
  // Firefox suppresses the native `dblclick` event when preventDefault() is
  // called on pointerdown, so relying on it missed every double-click there.

  /* ─── LAYER LIST DRAG-AND-DROP REORDERING ──────────────────────── */
  const layerList = document.getElementById('layer-list');

  /* ─── TOUCH MULTI-SELECT CHECKBOX ────────────────────────────────
     Tablets have no shift key, so on touch devices the layers panel
     shows a checkbox; while it is checked, tapping a layer row toggles
     it in/out of the multi-selection (the same mechanism shift-click
     uses on desktop). */
  const multiSelectToggle = document.getElementById('layer-multiselect');
  const multiSelectCheckbox = document.getElementById('layer-multiselect-checkbox');
  if (multiSelectToggle) {
    multiSelectToggle.style.display = UI.touchUI ? '' : 'none';
  }
  if (multiSelectCheckbox) {
    multiSelectCheckbox.addEventListener('change', () => {
      if (multiSelectCheckbox.checked) return;
      // Unchecking returns to single-select: keep only the primary layer.
      const keep = State.selectedIds.includes(State.selectedId)
        ? [State.selectedId]
        : State.selectedIds.slice(-1);
      State.selectedIds = keep.filter(Boolean);
      UI.refreshLayerList();
      UI.refreshProperties();
      Renderer.drawOverlay();
    });
  }

  let draggedLayerId = null;

  function clearDragIndicators() {
    layerList.querySelectorAll('.layer-row').forEach(r => {
      r.classList.remove('drag-over-top', 'drag-over-bottom');
    });
  }

  layerList.addEventListener('dragstart', e => {
    // Dragging down the lock column toggles lock state; do not start a row reorder.
    if (e.target.closest('.layer-lock')) {
      e.preventDefault();
      return;
    }
    const row = e.target.closest('.layer-row');
    if (!row) return;
    const layer = State.layers.find(l => l.id === row.dataset.layerId);
    if (!layer || layer.locked) {
      e.preventDefault();
      return;
    }
    draggedLayerId = layer.id;
    UI._suppressLayerClick = true;
    e.dataTransfer.setData('text/plain', layer.id);
    e.dataTransfer.setData('application/x-supercollage-layer', layer.id);
    e.dataTransfer.effectAllowed = 'move';
    row.classList.add('dragging');
  });

  layerList.addEventListener('dragend', e => {
    const row = e.target.closest('.layer-row');
    if (row) row.classList.remove('dragging');
    clearDragIndicators();
    draggedLayerId = null;
    // Delay clearing the click guard so any post-drag click is ignored
    setTimeout(() => { UI._suppressLayerClick = false; }, 0);
  });

  layerList.addEventListener('dragover', e => {
    e.preventDefault();
    if (!draggedLayerId) return;
    e.dataTransfer.dropEffect = 'move';

    const row = e.target.closest('.layer-row');
    clearDragIndicators();
    if (!row) return;

    const rect = row.getBoundingClientRect();
    const overTop = e.clientY < rect.top + rect.height / 2;
    row.classList.add(overTop ? 'drag-over-top' : 'drag-over-bottom');
  });

  layerList.addEventListener('dragleave', e => {
    const row = e.target.closest('.layer-row');
    if (row && !layerList.contains(e.relatedTarget)) {
      row.classList.remove('drag-over-top', 'drag-over-bottom');
    }
  });

  layerList.addEventListener('drop', e => {
    e.preventDefault();
    // The reorder below re-renders the list and removes the dragged row. When
    // the source node is gone mid-drop, the browser never fires `dragend`, so
    // clear the click guard here too — otherwise it stays stuck `true` and
    // blocks all future layer-row selection until a page reload.
    setTimeout(() => { UI._suppressLayerClick = false; }, 0);
    const sourceId = e.dataTransfer.getData('text/plain') || draggedLayerId;
    const row = e.target.closest('.layer-row');
    clearDragIndicators();
    draggedLayerId = null;
    if (!sourceId) return;

    const N = State.layers.length;
    let targetStateIndex;
    if (row) {
      const domIdx = [...layerList.querySelectorAll('.layer-row')].indexOf(row);
      const overTop = e.clientY < row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2;
      const slot = overTop ? domIdx : domIdx + 1;
      targetStateIndex = N - slot;
    } else {
      // Dropped in empty list space → move to bottom (index 0 in State.layers)
      targetStateIndex = 0;
    }

    LayerManager.moveToIndex(sourceId, targetStateIndex);
  });

  /* ─── PAGE LIST DRAG-AND-DROP REORDERING ─────────────────────────── */
  const pageList = document.getElementById('page-list');
  let draggedPageId = null;

  function clearPageDragIndicators() {
    pageList.querySelectorAll('.page-row').forEach(r => {
      r.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-page', 'drag-over-left', 'drag-over-right');
    });
  }

  function isLayerDrag(e) {
    return e.dataTransfer.types.includes('application/x-supercollage-layer');
  }

  function resolveDropTargetPage(row, clientX) {
    const unitId = row?.dataset.unitId;
    if (!unitId || !State.project?.pageOrder) return null;
    const units = computeViewUnits(State.project.pageOrder, State.project.booklet?.binding);
    const unit = units.find(u => u.id === unitId);
    if (!unit) return null;
    if (unit.type === 'page') return unit.pageId;

    // Spread unit: choose left or right page based on horizontal drop position.
    const rect = row.getBoundingClientRect();
    const overLeft = clientX < rect.left + rect.width / 2;
    return overLeft ? unit.leftPageId : unit.rightPageId;
  }

  pageList.addEventListener('dragstart', e => {
    const row = e.target.closest('.page-row');
    if (!row) return;
    draggedPageId = row.dataset.unitId;
    UI._suppressLayerClick = true;
    e.dataTransfer.setData('text/plain', draggedPageId);
    e.dataTransfer.effectAllowed = 'move';
    row.classList.add('dragging');
  });

  pageList.addEventListener('dragend', e => {
    const row = e.target.closest('.page-row');
    if (row) row.classList.remove('dragging');
    clearPageDragIndicators();
    draggedPageId = null;
    setTimeout(() => { UI._suppressLayerClick = false; }, 0);
  });

  pageList.addEventListener('dragover', e => {
    e.preventDefault();
    const layerDrag = isLayerDrag(e);
    if (!draggedPageId && !layerDrag) return;

    e.dataTransfer.dropEffect = 'move';
    const row = e.target.closest('.page-row');
    clearPageDragIndicators();
    if (!row) return;

    if (layerDrag) {
      const unitId = row.dataset.unitId;
      const units = computeViewUnits(State.project.pageOrder, State.project.booklet?.binding);
      const unit = units.find(u => u.id === unitId);
      if (unit?.type === 'spread') {
        const rect = row.getBoundingClientRect();
        const overLeft = e.clientX < rect.left + rect.width / 2;
        row.classList.add(overLeft ? 'drag-over-left' : 'drag-over-right');
      } else {
        row.classList.add('drag-over-page');
      }
      return;
    }

    const rect = row.getBoundingClientRect();
    const overTop = e.clientY < rect.top + rect.height / 2;
    row.classList.add(overTop ? 'drag-over-top' : 'drag-over-bottom');
  });

  pageList.addEventListener('dragleave', e => {
    const row = e.target.closest('.page-row');
    if (row && !pageList.contains(e.relatedTarget)) {
      row.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-page', 'drag-over-left', 'drag-over-right');
    }
  });

  pageList.addEventListener('drop', e => {
    e.preventDefault();
    // Same guard-recovery as the layer list: the reorder re-renders and removes
    // the dragged row, so `dragend` may never fire to clear the click guard.
    setTimeout(() => { UI._suppressLayerClick = false; }, 0);
    const row = e.target.closest('.page-row');
    clearPageDragIndicators();

    // Handle layer drops first.
    const draggedLayerId = e.dataTransfer.getData('application/x-supercollage-layer');
    if (draggedLayerId) {
      const targetPageId = resolveDropTargetPage(row, e.clientX);
      if (targetPageId) {
        LayerManager.moveToPage(draggedLayerId, targetPageId);
      }
      draggedPageId = null;
      return;
    }

    const sourceId = e.dataTransfer.getData('text/plain') || draggedPageId;
    draggedPageId = null;
    if (!sourceId) return;

    const rows = [...pageList.querySelectorAll('.page-row')];
    const sourceIdx = rows.findIndex(r => r.dataset.unitId === sourceId);
    if (sourceIdx === -1) return;

    let targetIdx;
    if (row) {
      const domIdx = rows.indexOf(row);
      const overTop = e.clientY < row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2;
      targetIdx = overTop ? domIdx : domIdx + 1;
    } else {
      targetIdx = rows.length;
    }

    if (targetIdx === sourceIdx || targetIdx === sourceIdx + 1) return;

    const order = State.project.pageOrder.filter(id => id !== sourceId);
    let insertIdx = targetIdx;
    if (targetIdx > sourceIdx) insertIdx--;
    insertIdx = Math.max(0, Math.min(order.length, insertIdx));
    order.splice(insertIdx, 0, sourceId);

    PageManager.reorderPages(order).then(() => {
      State.pages.sort((a, b) => {
        const ai = order.indexOf(a.id), bi = order.indexOf(b.id);
        return ai - bi;
      });
      UI.refreshPageList();
    });
  });

  document.querySelectorAll('.close-box').forEach(box => {
    box.addEventListener('click', () => {
      document.getElementById('main-app').style.display = 'none';
      showProjectDialog();
    });
  });

  function numField(id, field) {
    document.getElementById(id).addEventListener('change', async e => {
      const l = selectedLayer(); if (!l) return;
      pushUndo(snapshotLayer(l));
      const prev = l[field];
      l[field] = parseFloat(e.target.value) || 0;
      // Numeric rotation: linked layers rotate with the primary by the
      // same delta — drag-rotation already carries them (extraSnaps),
      // and a difference-mask's mask + color copy must not be left
      // behind when the angle is typed in instead of dragged.
      if (field === 'rotation') {
        const rotDelta = l[field] - prev;
        if (rotDelta) {
          for (const el of getScaleGroup(l)) {
            pushUndo(snapshotLayer(el));
            el.rotation += rotDelta;
            DB.saveLayer(el);
          }
        }
      }
      const isSizeField = field === 'width' || field === 'height';
      if (l.isText && isSizeField) {
        l.setNaturalSize(l.width, l.height);
        l._dirty = true;
      }
      // Text layers whose box is changing: font scales with the block,
      // then the box is grown to hold the scaled type (never clipped).
      const textLayers = (l.isText && isSizeField) ? [l] : [];
      // Linked layers resize together: scale them by the same factor,
      // keeping each layer's center fixed. The primary keeps its center too —
      // otherwise an aligned group (e.g. a base layer and its image mask)
      // would slide out of alignment on every numeric resize, since only the
      // siblings grew about their centers. Image-mask layers of the group
      // follow their base so mask alignment survives the resize.
      if (isSizeField && prev > 0 && l[field] > 0) {
        const factor = l[field] / prev;
        if (Math.abs(factor - 1) > 1e-9) {
          const sx = field === 'width' ? factor : 1;
          const sy = field === 'height' ? factor : 1;
          if (l.isText) scaleTextMetrics(l, l, sx, sy);
          const group = getScaleGroup(l);
          if (group.length) {
            if (field === 'width') l.x = (l.x + prev / 2) - l.width / 2;
            else l.y = (l.y + prev / 2) - l.height / 2;
          }
          for (const el of group) {
            pushUndo(snapshotLayer(el));
            const cx = el.x + el.width / 2;
            const cy = el.y + el.height / 2;
            if (field === 'width') el.width = Math.max(10, el.width * factor);
            else el.height = Math.max(10, el.height * factor);
            el.x = cx - el.width / 2;
            el.y = cy - el.height / 2;
            if (el.isText) {
              el.setNaturalSize(el.width, el.height);
              el._dirty = true;
              textLayers.push(el);
            }
            DB.saveLayer(el);
          }
        }
      }
      await Promise.all(textLayers.map(tl => refitTextLayer(tl)));
      // Refit may have grown a text box after its save above — persist the
      // final size for every group member.
      for (const tl of textLayers) {
        if (tl !== l) DB.saveLayer(tl);
      }
      DB.saveLayer(l);
      Renderer.schedule();
    });
  }
  function rangeField(id, field, valId) {
    let pushed = false;
    document.getElementById(id).addEventListener('input', e => {
      const l = selectedLayer(); if (!l) return;
      if (!pushed) { pushUndo(snapshotLayer(l)); pushed = true; }
      l[field] = parseFloat(e.target.value);
      document.getElementById(valId).textContent = e.target.value;
      l._dirty = true;
      Renderer.schedule();
    });
    document.getElementById(id).addEventListener('change', () => {
      pushed = false;
      const l = selectedLayer(); if (l) DB.saveLayer(l);
    });
  }

  numField('prop-x', 'x'); numField('prop-y', 'y');
  numField('prop-w', 'width'); numField('prop-h', 'height');
  numField('prop-rot', 'rotation');
  rangeField('prop-brightness', 'brightness', 'val-brightness');
  rangeField('prop-contrast',   'contrast',   'val-contrast');

  document.getElementById('btn-invert-image').addEventListener('click', () => {
    const l = selectedLayer(); if (!l) return;
    pushUndo(snapshotLayer(l));
    l.invert = !l.invert;
    l._dirty = true;
    UI.refreshProperties();
    Renderer.schedule();
    DB.saveLayer(l);
  });
  rangeField('prop-halftone-size', 'halftoneSize', 'val-halftone-size');
  rangeField('prop-halftone-angle', 'halftoneAngle', 'val-halftone-angle');

  document.querySelectorAll('.halftone-opt').forEach(btn => {
    btn.addEventListener('click', () => {
      const l = selectedLayer(); if (!l) return;
      pushUndo(snapshotLayer(l));
      l.halftoneType = btn.dataset.halftone;
      l._dirty = true;
      document.querySelectorAll('.halftone-opt').forEach(b => b.classList.toggle('active', b === btn));
      DB.saveLayer(l);
      UI.refreshProperties();
      Renderer.schedule();
    });
  });

  // ── Spectrolite separation methods (see separation-methods.js) ─────
  document.getElementById('prop-halftone-shape')?.addEventListener('change', e => {
    const l = selectedLayer(); if (!l) return;
    pushUndo(snapshotLayer(l));
    l.halftoneShape = e.target.value;
    l._dirty = true;
    DB.saveLayer(l);
    Renderer.schedule();
  });

  document.getElementById('prop-dither-method')?.addEventListener('change', e => {
    const l = selectedLayer(); if (!l) return;
    pushUndo(snapshotLayer(l));
    l.ditherMethod = e.target.value;
    l._dirty = true;
    DB.saveLayer(l);
    Renderer.schedule();
  });

  const inkOpacityEl = document.getElementById('prop-ink-opacity');
  if (inkOpacityEl) {
    let opacityPushed = false;
    inkOpacityEl.addEventListener('input', () => {
      const l = selectedLayer(); if (!l || !l.isColorSeparation) return;
      if (!opacityPushed) { pushUndo(snapshotLayer(l)); opacityPushed = true; }
      const v = parseFloat(inkOpacityEl.value) / 100;
      l.inkOpacities = l.separationColors.map(() => v);
      document.getElementById('val-ink-opacity').textContent = inkOpacityEl.value + '%';
      l._dirty = true;
      Renderer.schedule();
    });
    inkOpacityEl.addEventListener('change', () => {
      opacityPushed = false;
      const l = selectedLayer(); if (l) DB.saveLayer(l);
    });
  }

  document.getElementById('prop-sep-style')?.addEventListener('change', e => {
    const l = selectedLayer();
    if (!l || !l.isColorSeparation) return;
    pushUndo(snapshotLayer(l));
    const style = e.target.value;
    if (style === 'cmykish' && !(l.sepPaletteDefault)) {
      l.sepPaletteDefault = l.separationColors.slice();
      const cfg = defaultCmykishConfig(l.separationColors);
      l.cmykishConfig = cfg;
      l.separationColors = cfg.channelInkHexes.slice();
    } else if (style === 'cmykish') {
      // Reassign channel inks against the *current* palette
      const pal = l.sepPaletteDefault?.length ? l.sepPaletteDefault : RISO_COLORS.filter(c => c.hex !== '#FFFFFF').map(c => c.hex);
      const cfg = defaultCmykishConfig(pal);
      l.cmykishConfig = cfg;
      l.separationColors = cfg.channelInkHexes.slice();
    } else {
      // posterize / lut: restore the full palette plate order
      const pal = l.sepPaletteDefault || l._lutSepColors
        || RISO_COLORS.filter(c => c.hex !== '#FFFFFF').map(c => c.hex);
      l.separationColors = pal.slice();
      if (style === 'posterize') {
        l.posterizeConfig = defaultPosterizeConfig(pal);
      } else {
        l.posterizeConfig = null;
        l.cmykishConfig = null;
      }
    }
    l.sepAngles = defaultSepAngles(l.separationColors);
    // Reconcile per-ink opacity array with the new plate count
    const oldOps = Array.isArray(l.inkOpacities) ? l.inkOpacities : null;
    l.inkOpacities = l.separationColors.map((_, i) => oldOps?.[i] ?? 1);
    l.separationPlates = l.separationPlates || new Map();
    if (l._originalCanvas) {
      rebuildLayerSepPlates(l, l._originalCanvas);
    }
    l._dirty = true;
    DB.saveLayer(l);
    UI.refreshProperties();
    Renderer.schedule();
  });

  document.getElementById('color-swatches')?.addEventListener('click', async e => {
    const sw = e.target.closest('.color-swatch');
    if (!sw) {
      // "+" at the end of the palette: open the ink mixing view.
      if (e.target.closest('.color-swatch-add')) {
        showBucketMixDialog();
      }
      return;
    }
    if (!selectedLayer()) return;
    await applySolidColorToSelected(sw.dataset.color);
  });

  // Double-click a palette swatch to edit that color. A mixed ink (a
  // palette entry with a stored recipe) re-opens the Mix Ink window
  // pre-loaded with its recipe; saving there updates the ink and every
  // layer printing it. Plain colors open the Edit Colors manager on the
  // matching row (rename or re-tint).
  document.getElementById('color-swatches')?.addEventListener('dblclick', async e => {
    const sw = e.target.closest('.color-swatch');
    if (!sw) return;
    const entry = RISO_COLORS.find(c =>
      c.hex.toUpperCase() === sw.dataset.color?.toUpperCase() &&
      c.inks && Object.keys(c.inks).length > 0);
    if (entry && editMixedPaletteInk(entry.hex)) return;
    showColorManagerDialog();
    const row = document.querySelector(
      `#color-manager-list .color-manager-row[data-original-hex="${sw.dataset.color}"]`);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.style.outline = '2px solid var(--blue, #252D59)';
      row.querySelector('.color-manager-color')?.focus();
      setTimeout(() => { row.style.outline = ''; }, 1500);
    }
  });

  // Text layer property controls
  let _textSaveTimer = null;
  let _textUndoPushed = false;
  function autoSizeLineTextLayer(l) {
    if (!l || !l.isText) return;
    const c = autoSizeLineTextLayer._ctx ??= document.createElement('canvas').getContext('2d');
    c.font = `${l.textFontStyle} ${l.textFontWeight} ${l.textFontSize}px "${l.textFontFamily}"`;
    const text = (l.text || '').replace(/[\r\n]+/g, ' ');
    const w = Math.max(40, Math.ceil(c.measureText(text).width + l.textLetterSpacing * Math.max(0, text.length) + 40));
    const h = Math.ceil(l.textFontSize * l.textLineHeight * 1.25);
    l.width = w;
    l.height = h;
    l.setNaturalSize(w, h);
  }
  function updateTextField(field, value, parser = v => v) {
    const l = selectedLayer(); if (!l || !l.isText) return;
    // Typing in the textarea fires per-keystroke — snapshot once per burst,
    // and debounce the IndexedDB write so we don't thrash the DB.
    const isTyping = field === 'text';
    if (!isTyping || !_textUndoPushed) {
      pushUndo(snapshotLayer(l));
      if (isTyping) _textUndoPushed = true;
    }
    let parsed = parser(value);
    if (field === 'text') parsed = String(parsed).replace(/[\r\n]+/g, ' ');
    l[field] = parsed;
    if (field === 'text') syncTextLayerName(l);
    if (field === 'text' || field === 'textFontFamily' || field === 'textFontSize' ||
        field === 'textFontWeight' || field === 'textFontStyle' ||
        field === 'textLetterSpacing' || field === 'textLineHeight') {
      autoSizeLineTextLayer(l);
    }
    l._originalCanvas = null;
    l._exportOriginalCanvas = null;
    l._dirty = true;
    if (isTyping) {
      clearTimeout(_textSaveTimer);
      _textSaveTimer = setTimeout(() => { _textSaveTimer = null; _textUndoPushed = false; DB.saveLayer(l); }, 400);
    } else {
      _textUndoPushed = false;
      DB.saveLayer(l);
    }
    UI.refreshProperties();
    UI.refreshLayerList();
    Renderer.schedule();
  }

  const onPropTextChange = e => {
    updateTextField('text', e.target.value);
  };
  const propText = document.getElementById('prop-text');
  propText?.addEventListener('input', onPropTextChange);
  propText?.addEventListener('change', onPropTextChange);
  propText?.addEventListener('blur', onPropTextChange);
  document.addEventListener('input', e => {
    if (e.target && e.target.id === 'prop-text') onPropTextChange(e);
  });
  document.addEventListener('focusout', e => {
    if (e.target && e.target.id === 'prop-text') onPropTextChange(e);
  });
  document.getElementById('prop-text-font')?.addEventListener('change', e => {
    const font = e.target.value;
    updateTextField('textFontFamily', font);
    const layer = selectedLayer();
    populateVariantSelect(font, layer?.textFontWeight ?? 400, layer?.textFontStyle);
    const [weight, style] = document.getElementById('prop-text-variant').value.split(':');
    updateTextField('textFontWeight', weight, parseInt);
    updateTextField('textFontStyle', style);
  });
  document.getElementById('prop-text-size-range')?.addEventListener('input', e => {
    document.getElementById('prop-text-size').value = e.target.value;
    updateTextField('textFontSize', e.target.value, parseFloat);
  });
  document.getElementById('prop-text-size')?.addEventListener('change', e => {
    document.getElementById('prop-text-size-range').value = e.target.value;
    updateTextField('textFontSize', e.target.value, parseFloat);
  });
  document.getElementById('prop-text-variant')?.addEventListener('change', e => {
    const [weight, style] = e.target.value.split(':');
    updateTextField('textFontWeight', weight, parseInt);
    updateTextField('textFontStyle', style);
  });
  document.getElementById('prop-text-spacing')?.addEventListener('change', e => {
    updateTextField('textLetterSpacing', e.target.value, parseFloat);
  });
  document.getElementById('prop-text-leading')?.addEventListener('change', e => {
    updateTextField('textLineHeight', e.target.value, parseFloat);
  });
  document.getElementById('prop-text-align')?.addEventListener('change', e => {
    updateTextField('textAlign', e.target.value);
  });

  /* ── Brush pop-out ── */
  const brushPopout = document.getElementById('brush-popout');
  const brushPopoutTrigger = document.getElementById('brush-popout-trigger');
  const brushPopoutRange = document.getElementById('brush-popout-range');
  const brushPopoutInput = document.getElementById('brush-popout-input');

  function setBrushSize(size) {
    const n = Math.max(4, Math.min(300, parseInt(size) || 30));
    State.brushSize = n;
    if (State.tool !== 'mask-draw' && State.tool !== 'mask-erase') {
      UI.setTool('mask-draw');
    }
    UI.updateBrushPopout();
    UI.updateBrushCursorSize();
  }

  function positionPopout(popout, trigger) {
    const popoutHeight = 340;
    const toolbar = document.getElementById('toolbar-window');
    const toolbarRect = toolbar.getBoundingClientRect();
    const triggerBottom = toolbarRect.top + trigger.offsetTop + trigger.offsetHeight;
    const spaceBelow = window.innerHeight - triggerBottom;
    const spaceAbove = toolbarRect.top + trigger.offsetTop;
    if (spaceBelow >= popoutHeight + 4) {
      popout.style.top = (trigger.offsetTop + trigger.offsetHeight + 4) + 'px';
    } else if (spaceAbove >= popoutHeight + 4) {
      popout.style.top = (trigger.offsetTop - popoutHeight - 4) + 'px';
    } else {
      popout.style.top = (trigger.offsetTop + trigger.offsetHeight + 4) + 'px';
    }
  }

  if (brushPopoutTrigger) {
    brushPopoutTrigger.addEventListener('click', e => {
      e.stopPropagation();
      if (brushPopout.classList.contains('hidden')) {
        positionPopout(brushPopout, brushPopoutTrigger);
        brushPopout.classList.remove('hidden');
      } else {
        brushPopout.classList.add('hidden');
      }
    });
  }

  if (brushPopoutRange) {
    brushPopoutRange.addEventListener('input', e => setBrushSize(e.target.value));
  }

  if (brushPopoutInput) {
    brushPopoutInput.addEventListener('change', e => setBrushSize(e.target.value));
  }

  document.addEventListener('click', e => {
    if (!brushPopout || brushPopout.classList.contains('hidden')) return;
    if (!brushPopout.contains(e.target) && e.target !== brushPopoutTrigger) {
      brushPopout.classList.add('hidden');
    }
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') brushPopout?.classList.add('hidden');
  });

  /* ── Brush cursor ── */
  const brushCursor = document.getElementById('brush-cursor');

  function isMaskTool() {
    return State.tool === 'mask-draw' || State.tool === 'mask-erase';
  }

  overlayCanvas.addEventListener('mousemove', e => {
    if (!isMaskTool()) return;
    const wrapperRect = document.getElementById('canvas-wrapper').getBoundingClientRect();
    brushCursor.style.left = (e.clientX - wrapperRect.left)  + 'px';
    brushCursor.style.top  = (e.clientY - wrapperRect.top)   + 'px';
  });

  overlayCanvas.addEventListener('mouseenter', e => {
    if (!isMaskTool()) return;
    UI.updateBrushCursorSize();
    brushCursor.style.display = 'block';
  });

  overlayCanvas.addEventListener('mouseleave', () => {
    brushCursor.style.display = 'none';
  });

  // Shape properties (right-panel Border section)
  const shapeFillCheck = document.getElementById('prop-shape-fill');
  const shapeBorderCheck = document.getElementById('prop-shape-border');
  const shapeStrokeWidthRange = document.getElementById('prop-shape-stroke-width');
  const shapeStrokeWidthNum = document.getElementById('prop-shape-stroke-width-num');
  const shapeStrokeWidthRow = document.getElementById('shape-stroke-width-row');

  async function applyShapeChange(layer, mutator) {
    pushUndo(snapshotLayer(layer));
    mutator(layer);
    UI.refreshShapeProperties(layer);
    await rerenderShapeLayer(layer);
    DB.saveLayer(layer);
  }

  function getSelectedLayersForEdit(primaryOnly = false) {
    const primary = selectedLayer();
    if (!primary) return [];
    if (primaryOnly || State.selectedIds.length <= 1) return [primary];
    return State.selectedIds
      .map(id => State.layers.find(l => l.id === id))
      .filter(Boolean);
  }

  function selectionBounds(layers) {
    if (!layers.length) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const l of layers) {
      minX = Math.min(minX, l.x);
      minY = Math.min(minY, l.y);
      maxX = Math.max(maxX, l.x + l.width);
      maxY = Math.max(maxY, l.y + l.height);
    }
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    return { x: minX, y: minY, width, height };
  }

  function syncGradientStretchBounds(layers) {
    const targets = layers.filter(l => l && l.colorMode === 'gradient' && l.gradient);
    if (targets.length <= 1) {
      // Single gradient layer: no cross-layer stretch.
      targets.forEach(l => { l.gradientBounds = null; });
      return targets;
    }
    const bounds = selectionBounds(layers);
    targets.forEach(l => { l.gradientBounds = bounds ? { ...bounds } : null; });
    return targets;
  }

  function cloneGradient(g) {
    return g ? JSON.parse(JSON.stringify(g)) : g;
  }

  async function applySolidColorToSelected(hex) {
    const layers = getSelectedLayersForEdit();
    if (!layers.length) return;
    const shapeLayers = layers.filter(l => l.isShape && !l.isColorSeparation);
    const normalLayers = layers.filter(l => !(l.isShape && !l.isColorSeparation));
    // No-op when every selected layer already prints this ink: re-applying
    // would push undo snapshots and re-render the palette strip for no
    // visible change — and the re-render drops the clicked swatch element,
    // so a following dblclick would never land on it (double-clicking a
    // palette color to edit it must survive that).
    const currentInk = l => (l.isShape && !l.isColorSeparation)
      ? (l.shapeHasFill ? (l.shapeFillColor || l.color) : l.shapeStrokeColor)
      : l.color;
    if (layers.every(l => (currentInk(l) || '').toUpperCase() === hex.toUpperCase())) return;
    for (const l of normalLayers) {
      pushUndo(snapshotLayer(l));
      l.color = hex;
      l._dirty = true;
      DB.saveLayer(l);
    }
    for (const l of shapeLayers) {
      await applyShapeChange(l, layer => {
        if (layer.shapeHasFill) {
          layer.shapeFillColor = hex;
        } else {
          layer.shapeStrokeColor = hex;
        }
        layer.color = hex;
      });
    }
    UI.refreshColorSwatches();
    UI.refreshLayerList();
    UI.refreshProperties();
    Renderer.schedule();
  }

  // Shape part radios: exactly one part per shape layer. Selecting a part
  // the layer doesn't have spawns a sibling layer for it (see
  // LayerManager.spawnShapePart) — the inside keeps its own layer and ink,
  // the outline gets its own layer and ink. Selecting a layer's existing
  // part never fires `change`, so re-clicking is a safe no-op.
  if (shapeFillCheck) {
    shapeFillCheck.addEventListener('change', () => {
      const l = selectedLayer(); if (!l || !l.isShape) return;
      if (!shapeFillCheck.checked) return;
      LayerManager.spawnShapePart(l.id, 'fill');
    });
  }

  if (shapeBorderCheck) {
    shapeBorderCheck.addEventListener('change', () => {
      const l = selectedLayer(); if (!l || !l.isShape) return;
      if (!shapeBorderCheck.checked) return;
      LayerManager.spawnShapePart(l.id, 'border');
    });
  }

  function setShapeStrokeWidthForLayer(width) {
    const n = Math.max(1, Math.min(50, parseInt(width) || 4));
    const l = selectedLayer();
    if (!l || !l.isShape) return;
    l.shapeStrokeWidth = n;
    if (shapeStrokeWidthRange) shapeStrokeWidthRange.value = n;
    if (shapeStrokeWidthNum) shapeStrokeWidthNum.value = n;
  }

  let strokeWidthPushed = false;
  if (shapeStrokeWidthRange) {
    shapeStrokeWidthRange.addEventListener('input', () => {
      const l = selectedLayer(); if (!l || !l.isShape) return;
      if (!strokeWidthPushed) { pushUndo(snapshotLayer(l)); strokeWidthPushed = true; }
      setShapeStrokeWidthForLayer(shapeStrokeWidthRange.value);
      rerenderShapeLayer(l);
    });
    shapeStrokeWidthRange.addEventListener('change', () => {
      strokeWidthPushed = false;
      const l = selectedLayer(); if (l && l.isShape) DB.saveLayer(l);
    });
  }

  if (shapeStrokeWidthNum) {
    shapeStrokeWidthNum.addEventListener('change', () => {
      const l = selectedLayer(); if (!l || !l.isShape) return;
      applyShapeChange(l, () => setShapeStrokeWidthForLayer(shapeStrokeWidthNum.value));
    });
  }

  document.getElementById('poly-sides-input').addEventListener('input', e => {
    State.shapeSides = Math.max(3, Math.min(20, parseInt(e.target.value) || 6));
  });
  document.getElementById('poly-star-toggle').addEventListener('change', e => {
    State.shapeIsStar = e.target.checked;
    document.getElementById('star-ratio-row').style.display = State.shapeIsStar ? '' : 'none';
  });
  document.getElementById('star-ratio-input').addEventListener('input', e => {
    State.shapeStarRatio = parseInt(e.target.value) / 100;
    document.getElementById('star-ratio-val').textContent = e.target.value + '%';
  });

  // ── Gradient: mode toggle ─────────────────────────────────────────
  document.getElementById('btn-mode-solid').addEventListener('click', () => {
    const layers = getSelectedLayersForEdit(); if (!layers.length) return;
    for (const l of layers) {
      pushUndo(snapshotLayer(l));
      l.colorMode = 'solid';
      l.gradientBounds = null;
      l._dirty = true;
      DB.saveLayer(l);
    }
    UI.refreshLayerList(); UI.refreshProperties(); Renderer.schedule();
  });
  document.getElementById('btn-mode-gradient').addEventListener('click', () => {
    const layers = getSelectedLayersForEdit(); if (!layers.length) return;
    for (const l of layers) {
      pushUndo(snapshotLayer(l));
      l.colorMode = 'gradient';
      l._dirty = true;
    }
    // When multiple layers are selected, stretch the gradient continuously
    // across all selected sub items.
    syncGradientStretchBounds(layers);
    for (const l of layers) DB.saveLayer(l);
    UI.refreshLayerList(); UI.refreshProperties(); Renderer.schedule();
  });
  document.getElementById('btn-mode-pattern').addEventListener('click', () => {
    const layers = getSelectedLayersForEdit(); if (!layers.length) return;
    for (const l of layers) {
      pushUndo(snapshotLayer(l));
      l.colorMode = 'pattern';
      l.gradientBounds = null;
      l._dirty = true;
      DB.saveLayer(l);
    }
    UI.refreshLayerList(); UI.refreshProperties(); Renderer.schedule();
  });

  // ── Gradient: type buttons ────────────────────────────────────────
  document.querySelectorAll('.grad-type-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const primary = selectedLayer(); if (!primary) return;
      const targets = State.selectedIds.length > 1
        ? State.selectedIds.map(id => State.layers.find(l => l.id === id)).filter(l => l && l.colorMode === 'gradient')
        : (primary.colorMode === 'gradient' ? [primary] : []);
      if (!targets.length) return;
      for (const l of targets) { pushUndo(snapshotLayer(l)); l.gradient.type = btn.dataset.gradType; l._dirty = true; }
      syncGradientStretchBounds(getSelectedLayersForEdit());
      document.querySelectorAll('.grad-type-btn').forEach(b => b.classList.toggle('active', b === btn));
      refreshGradientEditor(primary); targets.forEach(l => DB.saveLayer(l)); Renderer.schedule();
    });
  });


  function getGradientEditTargets() {
    const primary = selectedLayer();
    if (!primary) return { primary: null, targets: [] };
    if (State.selectedIds.length > 1) {
      const all = State.selectedIds.map(id => State.layers.find(l => l.id === id)).filter(Boolean);
      const targets = all.filter(l => l.colorMode === 'gradient');
      return { primary, targets, allSelected: all };
    }
    return { primary, targets: primary.colorMode === 'gradient' ? [primary] : [], allSelected: [primary] };
  }
  // ── Gradient: angle slider ────────────────────────────────────────
  let gradAnglePushed = false;
  document.getElementById('grad-angle').addEventListener('input', e => {
    const { primary, targets, allSelected } = getGradientEditTargets(); if (!primary || !targets.length) return;
    const angle = parseInt(e.target.value);
    for (const l of targets) {
      if (!gradAnglePushed) pushUndo(snapshotLayer(l));
      l.gradient.angle = angle;
      l._dirty = true;
    }
    gradAnglePushed = true;
    syncGradientStretchBounds(allSelected || targets);
    document.getElementById('val-grad-angle').textContent = angle + '°';
    renderGradientBar(primary); Renderer.schedule();
  });
  document.getElementById('grad-angle').addEventListener('change', () => {
    const { targets } = getGradientEditTargets();
    gradAnglePushed = false;
    targets.forEach(l => DB.saveLayer(l));
  });

  // ── Gradient: center sliders ──────────────────────────────────────
  let gradCxPushed = false;
  document.getElementById('grad-cx').addEventListener('input', e => {
    const { primary, targets, allSelected } = getGradientEditTargets(); if (!primary || !targets.length) return;
    const v = parseInt(e.target.value) / 100;
    for (const l of targets) {
      if (!gradCxPushed) pushUndo(snapshotLayer(l));
      l.gradient.centerX = v;
      l._dirty = true;
    }
    gradCxPushed = true;
    syncGradientStretchBounds(allSelected || targets);
    renderGradientBar(primary); Renderer.schedule();
  });
  document.getElementById('grad-cx').addEventListener('change', () => {
    const { targets } = getGradientEditTargets();
    gradCxPushed = false;
    targets.forEach(l => DB.saveLayer(l));
  });
  let gradCyPushed = false;
  document.getElementById('grad-cy').addEventListener('input', e => {
    const { primary, targets, allSelected } = getGradientEditTargets(); if (!primary || !targets.length) return;
    const v = parseInt(e.target.value) / 100;
    for (const l of targets) {
      if (!gradCyPushed) pushUndo(snapshotLayer(l));
      l.gradient.centerY = v;
      l._dirty = true;
    }
    gradCyPushed = true;
    syncGradientStretchBounds(allSelected || targets);
    renderGradientBar(primary); Renderer.schedule();
  });
  document.getElementById('grad-cy').addEventListener('change', () => {
    const { targets } = getGradientEditTargets();
    gradCyPushed = false;
    targets.forEach(l => DB.saveLayer(l));
  });

  // ── Gradient: add stop ────────────────────────────────────────────
  document.getElementById('btn-add-stop').addEventListener('click', () => {
    const { primary, targets, allSelected } = getGradientEditTargets(); if (!primary || !targets.length) return;
    for (const l of targets) pushUndo(snapshotLayer(l));
    const refStops = primary.gradient.stops;
    const last = refStops[refStops.length - 1].position;
    const prev = refStops[refStops.length - 2].position;
    const newStop = { color: RISO_COLORS[0].hex, position: (last + prev) / 2 };
    for (const l of targets) {
      l.gradient.stops.splice(l.gradient.stops.length - 1, 0, { ...newStop });
      l._dirty = true;
    }
    syncGradientStretchBounds(allSelected || targets);
    refreshGradientEditor(primary); targets.forEach(l => DB.saveLayer(l)); Renderer.schedule();
  });

  // ── Gradient: stop list event delegation ─────────────────────────
  document.getElementById('gradient-stop-list').addEventListener('click', e => {
    const risoSw = e.target.closest('.stop-riso-sw');
    if (risoSw) {
      const { primary, targets, allSelected } = getGradientEditTargets(); if (!primary || !targets.length) return;
      const idx = parseInt(risoSw.dataset.stopIdx);
      for (const l of targets) {
        pushUndo(snapshotLayer(l));
        if (l.gradient.stops[idx]) l.gradient.stops[idx].color = risoSw.dataset.risoColor;
        l._dirty = true;
      }
      syncGradientStretchBounds(allSelected || targets);
      refreshGradientEditor(primary); targets.forEach(l => DB.saveLayer(l)); Renderer.schedule();
      return;
    }
    const removeBtn = e.target.closest('.stop-remove-btn');
    if (removeBtn && !removeBtn.disabled) {
      const { primary, targets, allSelected } = getGradientEditTargets(); if (!primary || !targets.length) return;
      const idx = parseInt(removeBtn.dataset.stopIdx);
      for (const l of targets) {
        pushUndo(snapshotLayer(l));
        if (l.gradient.stops.length > 2) {
          l.gradient.stops.splice(idx, 1);
          l._dirty = true;
        }
      }
      syncGradientStretchBounds(allSelected || targets);
      refreshGradientEditor(primary); targets.forEach(l => DB.saveLayer(l)); Renderer.schedule();
    }
  });

  // ── Gradient bar: drag to reposition stops ────────────────────────
  const gradBarCanvas = document.getElementById('gradient-bar-canvas');
  let gradDrag = null;
  gradBarCanvas.addEventListener('pointerdown', e => {
    const { primary, targets, allSelected } = getGradientEditTargets();
    if (!primary || !targets.length || primary.colorMode !== 'gradient') return;
    const rect = gradBarCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const w = gradBarCanvas.offsetWidth || 160;
    const stops = primary.gradient.stops;
    let hitIdx = -1, minDist = Infinity;
    stops.forEach((s, i) => {
      const d = Math.abs(s.position * w - x);
      if (d < 10 && d < minDist) { minDist = d; hitIdx = i; }
    });
    if (hitIdx === -1) return;
    for (const l of targets) pushUndo(snapshotLayer(l));
    gradBarCanvas.setPointerCapture(e.pointerId);
    gradDrag = { stopIdx: hitIdx, targetIds: targets.map(l => l.id), allIds: (allSelected || targets).map(l => l.id) };
    e.preventDefault();
  });
  gradBarCanvas.addEventListener('pointermove', e => {
    if (!gradDrag) return;
    const primary = selectedLayer(); if (!primary) return;
    const targets = gradDrag.targetIds.map(id => State.layers.find(l => l.id === id)).filter(Boolean);
    const all = gradDrag.allIds.map(id => State.layers.find(l => l.id === id)).filter(Boolean);
    const rect = gradBarCanvas.getBoundingClientRect();
    const w = gradBarCanvas.offsetWidth || 160;
    const x = Math.max(0, Math.min(w, e.clientX - rect.left));
    const pos = x / w;
    for (const l of targets) {
      if (!l.gradient.stops[gradDrag.stopIdx]) continue;
      l.gradient.stops[gradDrag.stopIdx].position = pos;
      l.gradient.stops.sort((a, b) => a.position - b.position);
      l._dirty = true;
    }
    syncGradientStretchBounds(all.length ? all : targets);
    refreshGradientEditor(primary); Renderer.schedule();
  });
  gradBarCanvas.addEventListener('pointerup', () => {
    if (gradDrag) {
      gradDrag.targetIds.forEach(id => { const l = State.layers.find(x => x.id === id); if (l) DB.saveLayer(l); });
      gradDrag = null;
    }
  });
  gradBarCanvas.addEventListener('pointercancel', () => {
    if (gradDrag) {
      gradDrag.targetIds.forEach(id => { const l = State.layers.find(x => x.id === id); if (l) DB.saveLayer(l); });
      gradDrag = null;
    }
  });

  // ── Pattern: type buttons ─────────────────────────────────────────
  document.querySelectorAll('.pat-type-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const l = selectedLayer(); if (!l) return;
      pushUndo(snapshotLayer(l));
      l.pattern.type = btn.dataset.patType; l._dirty = true;
      document.querySelectorAll('.pat-type-btn').forEach(b => b.classList.toggle('active', b === btn));
      refreshPatternEditor(l); DB.saveLayer(l); Renderer.schedule();
    });
  });

  // ── Pattern: color swatches ───────────────────────────────────────
  document.getElementById('pat-color1-swatches').addEventListener('click', e => {
    const sw = e.target.closest('.pat-color-sw');
    if (!sw) return;
    const l = selectedLayer(); if (!l) return;
    pushUndo(snapshotLayer(l));
    l.pattern.color1 = sw.dataset.patColor; l._dirty = true;
    refreshPatternEditor(l); DB.saveLayer(l); UI.refreshLayerList(); Renderer.schedule();
  });
  document.getElementById('pat-color2-swatches').addEventListener('click', e => {
    const sw = e.target.closest('.pat-color-sw');
    if (!sw) return;
    const l = selectedLayer(); if (!l) return;
    pushUndo(snapshotLayer(l));
    l.pattern.color2 = sw.dataset.patColor; l._dirty = true;
    refreshPatternEditor(l); DB.saveLayer(l); UI.refreshLayerList(); Renderer.schedule();
  });

  // ── Pattern: size slider ──────────────────────────────────────────
  let patSizePushed = false;
  document.getElementById('pat-size').addEventListener('input', e => {
    const l = selectedLayer(); if (!l) return;
    if (!patSizePushed) { pushUndo(snapshotLayer(l)); patSizePushed = true; }
    l.pattern.size = parseInt(e.target.value);
    document.getElementById('val-pat-size').textContent = l.pattern.size;
  });
  document.getElementById('pat-size').addEventListener('change', e => {
    patSizePushed = false;
    const l = selectedLayer(); if (!l) return;
    l._dirty = true; Renderer.schedule(); DB.saveLayer(l);
  });

  // ── Pattern: angle slider ─────────────────────────────────────────
  let patAnglePushed = false;
  document.getElementById('pat-angle').addEventListener('input', e => {
    const l = selectedLayer(); if (!l) return;
    if (!patAnglePushed) { pushUndo(snapshotLayer(l)); patAnglePushed = true; }
    l.pattern.angle = parseInt(e.target.value);
    document.getElementById('val-pat-angle').textContent = l.pattern.angle + '°';
  });
  document.getElementById('pat-angle').addEventListener('change', e => {
    patAnglePushed = false;
    const l = selectedLayer(); if (!l) return;
    l._dirty = true; Renderer.schedule(); DB.saveLayer(l);
  });

  // ── Page size unit / options helpers ──────────────────────────────
  function populateCreatePageSizeOptions(unit = 'imperial', selectedValue = null) {
    const container = document.getElementById('create-page-size-options');
    if (!container) return;
    container.innerHTML = '';
    let hasSelection = false;
    for (const [key, dims] of Object.entries(PAGE_SIZE_DIMS)) {
      if (dims.unit !== unit) continue;
      const label = document.createElement('label');
      const checked = key === selectedValue ? 'checked' : '';
      label.innerHTML = `<input type="radio" name="create-page-size" value="${key}" ${checked}> ${formatPageSizeLabel(key, unit)}`;
      container.appendChild(label);
      if (key === selectedValue) hasSelection = true;
    }
    const customLabel = document.createElement('label');
    const customChecked = selectedValue === 'custom' || !hasSelection ? 'checked' : '';
    customLabel.innerHTML = `<input type="radio" name="create-page-size" value="custom" ${customChecked}> Custom`;
    container.appendChild(customLabel);

    if (!hasSelection && selectedValue !== 'custom') {
      const first = container.querySelector('input[name="create-page-size"]');
      if (first) first.checked = true;
    }
  }

  function updateCreateCustomUnit(unit) {
    const unitSpan = document.getElementById('create-custom-unit');
    const wInput = document.getElementById('create-custom-width');
    const hInput = document.getElementById('create-custom-height');
    if (!unitSpan || !wInput || !hInput) return;
    const oldUnit = unitSpan.dataset.unit || 'imperial';
    if (oldUnit === unit) return;

    const w = parseFloat(wInput.value) || 0;
    const h = parseFloat(hInput.value) || 0;
    if (unit === 'metric') {
      wInput.value = w ? (w * 2.54).toFixed(1) : '8.9';
      hInput.value = h ? (h * 2.54).toFixed(1) : '5.1';
      wInput.min = '1'; wInput.max = '270'; wInput.step = '0.1';
      hInput.min = '1'; hInput.max = '270'; hInput.step = '0.1';
      unitSpan.textContent = 'cm @ 600dpi';
    } else {
      wInput.value = w ? (w / 2.54).toFixed(2) : '3.5';
      hInput.value = h ? (h / 2.54).toFixed(2) : '2';
      wInput.min = '1'; wInput.max = '100'; wInput.step = '0.25';
      hInput.min = '1'; hInput.max = '100'; hInput.step = '0.25';
      unitSpan.textContent = 'inches @ 600dpi';
    }
    unitSpan.dataset.unit = unit;
  }

  function updateCreateCustomVisibility() {
    const isCustom = document.querySelector('input[name="create-page-size"]:checked')?.value === 'custom';
    document.getElementById('create-custom-size-row').style.display = isCustom ? 'flex' : 'none';
  }

  function getCreateSizeUnit() {
    return document.querySelector('input[name="create-size-unit"]:checked')?.value || 'imperial';
  }

  // ── Wizard navigation helpers ─────────────────────────────────────
  const WIZARD_STEPS = ['units', 'page-size', 'pages'];

  function getActiveWizardStepIndex() {
    return Array.from(document.querySelectorAll('.wizard-step')).findIndex(s => s.classList.contains('active'));
  }

  function showWizardStep(index) {
    const steps = Array.from(document.querySelectorAll('.wizard-step'));
    if (index < 0 || index >= steps.length) return;
    steps.forEach((s, i) => s.classList.toggle('active', i === index));
    const nextBtn = document.getElementById('btn-create-next');
    if (nextBtn) nextBtn.textContent = index === steps.length - 1 ? 'Create' : 'Next';
    const backBtn = document.getElementById('btn-create-back');
    if (backBtn) backBtn.disabled = index === 0;
  }

  // Initialize options with the default unit.
  populateCreatePageSizeOptions('imperial', 'letter');

  document.querySelectorAll('input[name="create-size-unit"]').forEach(radio => {
    radio.addEventListener('change', async () => {
      const unit = getCreateSizeUnit();

      const currentPageSize = document.querySelector('input[name="create-page-size"]:checked')?.value;
      const pageFallback = unit === 'metric' ? 'a4' : 'letter';
      const pageDims = PAGE_SIZE_DIMS[currentPageSize];
      const nextPageSize = pageDims?.unit === unit ? currentPageSize : pageFallback;
      populateCreatePageSizeOptions(unit, nextPageSize);
      updateCreateCustomUnit(unit);
      updateCreateCustomVisibility();

      await DB.putSetting('pageSizeUnit', unit);
    });
  });

  document.getElementById('create-page-size-options')?.addEventListener('change', updateCreateCustomVisibility);

  // ── Create project dialog buttons ─────────────────────────────────
  document.getElementById('btn-create-new').addEventListener('click', () => {
    showCreateDialog();
  });

  document.getElementById('btn-create-back').addEventListener('click', () => {
    const current = getActiveWizardStepIndex();
    if (current > 0) {
      showWizardStep(current - 1);
    }
  });

  document.getElementById('btn-create-project-close').addEventListener('click', () => {
    hideCreateDialog();
  });

  document.getElementById('create-project-dialog').addEventListener('click', e => {
    if (e.target === document.getElementById('create-project-dialog')) hideCreateDialog();
  });

  async function createProjectFromWizard(btn) {
    const name = document.getElementById('create-project-name').value.trim();
    if (!name) { document.getElementById('create-project-name').focus(); return; }
    btn.disabled = true;
    try {
      const pageSize = document.querySelector('input[name="create-page-size"]:checked')?.value || 'letter';
      const pageCount = parseInt(document.querySelector('input[name="create-page-count"]:checked')?.value || '1', 10);
      const unit = getCreateSizeUnit();
      const project = {
        id: crypto.randomUUID(),
        name,
        pageSize,
        pageSizeUnit: unit,
        pageOrder: [],
        booklet: { binding: 'saddle-stitch', targetSheetSize: 'letter', pagesPerSheet: 1 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      let dims = PAGE_SIZE_DIMS[pageSize];
      if (pageSize === 'custom') {
        const wVal = parseFloat(document.getElementById('create-custom-width').value);
        const hVal = parseFloat(document.getElementById('create-custom-height').value);
        const max = unit === 'metric' ? 270 : 100;
        const min = 1;
        if (!wVal || !hVal || wVal < min || hVal < min || wVal > max || hVal > max) {
          alert(`Please enter valid dimensions between ${min} and ${max} ${unit === 'metric' ? 'cm' : 'inches'}.`);
          return;
        }
        const wIn = unit === 'metric' ? wVal / 2.54 : wVal;
        const hIn = unit === 'metric' ? hVal / 2.54 : hVal;
        project.customW = Math.round(wIn * 600);
        project.customH = Math.round(hIn * 600);
        dims = { w: project.customW, h: project.customH };
      }
      if (!dims) dims = PAGE_SIZE_DIMS['letter'];

      await DB.put('projects', project);
      await DB.putSetting('pageSizeUnit', unit);

      // Create requested number of blank pages.
      const pages = await PageManager.createPages(project.id, pageCount, dims.w, dims.h);
      project.pageOrder = pages.map(p => p.id);
      await DB.put('projects', project);

      document.getElementById('create-project-name').value = '';
      document.getElementById('create-project-dialog').classList.add('hidden');
      await openProject(project.id);
      showKofiToast();
    } finally {
      btn.disabled = false;
    }
  }

  document.getElementById('btn-create-next').addEventListener('click', async e => {
    const steps = Array.from(document.querySelectorAll('.wizard-step'));
    const current = getActiveWizardStepIndex();
    if (current < steps.length - 1) {
      showWizardStep(current + 1);
    } else {
      await createProjectFromWizard(e.currentTarget);
    }
  });

  document.getElementById('create-project-name').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const steps = Array.from(document.querySelectorAll('.wizard-step'));
      const current = getActiveWizardStepIndex();
      if (current < steps.length - 1) {
        showWizardStep(current + 1);
      } else {
        document.getElementById('btn-create-next').click();
      }
    }
  });

  // ── Project dialog buttons ────────────────────────────────────────
  document.getElementById('btn-open-project').addEventListener('click', () => {
    if (_selProjectId) openProject(_selProjectId);
  });

  document.getElementById('btn-delete-project').addEventListener('click', async () => {
    if (!_selProjectId) return;
    if (!confirm('Delete this project and all its layers? This cannot be undone.')) return;
    await DB.deleteProject(_selProjectId);
    if (State.project?.id === _selProjectId) {
      State.project = null; State.layers = []; State.selectedId = null;
      // The dialog can no longer be cancelled to an open project.
      document.getElementById('btn-close-project-dialog').style.display = 'none';
    }
    await loadProjectList();
  });

  // Cancel the project dialog (only possible when a project is already open):
  // the × button, the Escape key, or clicking the backdrop all dismiss it.
  document.getElementById('btn-close-project-dialog').addEventListener('click', hideProjectDialog);
  document.getElementById('project-dialog').addEventListener('click', e => {
    if (e.target === document.getElementById('project-dialog')) hideProjectDialog();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (!document.getElementById('create-project-dialog').classList.contains('hidden')) {
      hideCreateDialog();
      return;
    }
    if (!document.getElementById('remove-folio-dialog').classList.contains('hidden')) {
      UI.hideRemoveFolioDialog();
      return;
    }
    if (!document.getElementById('color-manager-dialog').classList.contains('hidden')) {
      hideColorManagerDialog();
      return;
    }
    if (document.getElementById('project-dialog').classList.contains('hidden')) return;
    hideProjectDialog();
  });

  // ── Export dialog controls ────────────────────────────────────────
  document.getElementById('export-target-size')?.addEventListener('change', updateExportLayoutInfo);
  document.getElementById('export-custom-width')?.addEventListener('change', updateExportLayoutInfo);
  document.getElementById('export-custom-height')?.addEventListener('change', updateExportLayoutInfo);
  document.querySelectorAll('input[name="export-binding"]').forEach(r =>
    r.addEventListener('change', updateExportLayoutInfo));
  document.querySelectorAll('input[name="export-booklet-layout"]').forEach(r =>
    r.addEventListener('change', updateExportLayoutInfo));
  document.querySelectorAll('input[name="export-layout"]').forEach(r =>
    r.addEventListener('change', updateExportLayoutInfo));
  document.getElementById('btn-export-set-target-image')?.addEventListener('click', () => {
    const select = document.getElementById('export-target-size');
    if (select) {
      select.value = 'image';
      updateExportLayoutInfo();
    }
  });

  // ── Composite export dialog controls ──────────────────────────────
  document.getElementById('composite-target-size')?.addEventListener('change', updateCompositeLayoutInfo);
  document.getElementById('composite-custom-width')?.addEventListener('change', updateCompositeLayoutInfo);
  document.getElementById('composite-custom-height')?.addEventListener('change', updateCompositeLayoutInfo);
  document.querySelectorAll('input[name="composite-booklet-layout"]').forEach(r =>
    r.addEventListener('change', updateCompositeLayoutInfo));
  document.getElementById('btn-composite-set-target-image')?.addEventListener('click', () => {
    const select = document.getElementById('composite-target-size');
    if (select) {
      select.value = 'image';
      updateCompositeLayoutInfo();
    }
  });

  // ── Export dialog buttons ─────────────────────────────────────────
  document.getElementById('btn-export-cancel').addEventListener('click', () => {
    // Stop the running export (checked between sheets) and close the dialog.
    ExportEngine.requestCancel?.();
    document.getElementById('export-dialog').classList.add('hidden');
  });

  document.getElementById('btn-export-go').addEventListener('click', async () => {
    document.getElementById('btn-export-go').disabled = true;
    // Open Ko-fi right away, synchronously inside the click gesture so popup
    // blockers allow it. The window closes itself once downloads finish
    // (see ExportEngine.export / exportBooklet).
    openKofiTab();
    await ExportEngine.export();
  });

  document.getElementById('btn-composite-cancel').addEventListener('click', () =>
    document.getElementById('composite-export-dialog').classList.add('hidden'));

  document.getElementById('btn-composite-go').addEventListener('click', async () => {
    document.getElementById('btn-composite-go').disabled = true;
    await ExportEngine.exportComposite();
  });

  // ── Menus ─────────────────────────────────────────────────────────
  document.querySelectorAll('.menu-item[data-menu]').forEach(item => {
    item.addEventListener('click', e => {
      const wasActive = item.classList.contains('active');
      document.querySelectorAll('.menu-item').forEach(m => m.classList.remove('active'));
      if (!wasActive) item.classList.add('active');
      e.stopPropagation();
    });
  });
  document.addEventListener('click', () =>
    document.querySelectorAll('.menu-item').forEach(m => m.classList.remove('active')));

  document.querySelectorAll('.menu-entry[data-action]').forEach(el => {
    el.addEventListener('click', e => {
      document.querySelectorAll('.menu-item').forEach(m => m.classList.remove('active'));
      handleAction(el.dataset.action);
      e.stopPropagation();
    });
  });

  // Update View menu labels when the menu opens
  document.querySelector('.menu-item[data-menu="view"]')?.addEventListener('click', () => {
    updateViewMenuLabels();
  });

  // ── Margin / Grid dialogs ─────────────────────────────────────────
  function hideDialog(id) { document.getElementById(id).classList.add('hidden'); }
  document.getElementById('btn-margins-ok')?.addEventListener('click', () => { applyMargins(); hideDialog('margins-dialog'); });
  document.getElementById('btn-margins-cancel')?.addEventListener('click', () => hideDialog('margins-dialog'));
  document.getElementById('margins-dialog')?.addEventListener('click', e => { if (e.target === document.getElementById('margins-dialog')) hideDialog('margins-dialog'); });
  document.getElementById('btn-grid-ok')?.addEventListener('click', () => { applyGrid(); hideDialog('grid-dialog'); });
  document.getElementById('btn-grid-cancel')?.addEventListener('click', () => hideDialog('grid-dialog'));
  document.getElementById('grid-dialog')?.addEventListener('click', e => { if (e.target === document.getElementById('grid-dialog')) hideDialog('grid-dialog'); });

  // ── Remove folio dialog ───────────────────────────────────────────
  document.getElementById('btn-cancel-remove-folio')?.addEventListener('click', () => UI.hideRemoveFolioDialog());
  document.getElementById('btn-confirm-remove-folio')?.addEventListener('click', async () => {
    const pageIds = UI.confirmRemoveFolio();
    if (!pageIds) return;
    UI.hideRemoveFolioDialog();
    await PageManager.removeFolio(pageIds);
  });
  document.getElementById('remove-folio-dialog')?.addEventListener('click', e => {
    if (e.target === document.getElementById('remove-folio-dialog')) UI.hideRemoveFolioDialog();
  });

  // ── Color manager dialog ──────────────────────────────────────────
  document.getElementById('btn-color-manager-ok')?.addEventListener('click', () => applyColorManagerChanges());
  document.getElementById('btn-color-manager-cancel')?.addEventListener('click', () => hideColorManagerDialog());
  document.getElementById('btn-add-color')?.addEventListener('click', () => addColorManagerRow());
  document.getElementById('btn-color-manager-reset')?.addEventListener('click', () => resetColorManagerToDefaults());
  document.getElementById('color-manager-list')?.addEventListener('click', e => {
    const btn = e.target.closest('.color-manager-remove');
    if (!btn) return;
    const row = btn.closest('.color-manager-row');
    if (row) row.remove();
  });
  document.getElementById('color-manager-dialog')?.addEventListener('click', e => {
    if (e.target === document.getElementById('color-manager-dialog')) hideColorManagerDialog();
  });

  // ── Toolbar & panel buttons ───────────────────────────────────────
  // Switching tools always commits an in-progress on-canvas text edit.
  const setToolSafe = tool => {
    if (TextEditor.active()) TextEditor.commit();
    // A pending bucket region fill belongs to the gesture it was
    // scheduled for; starting a new tool (or key) drops it.
    BucketTool.cancelPending();
    UI.setTool(tool);
  };
  document.querySelectorAll('.tool-btn[data-tool]').forEach(btn =>
    btn.addEventListener('click', () => {
      setToolSafe(btn.dataset.tool);
    }));
  // The Mix Ink window opens only from the ink swatch below the bucket —
  // never from the tool button itself.
  document.getElementById('bucket-color-swatch')?.addEventListener('click', () => {
    BucketTool.showMixDialog();
  });

  // All data-action buttons outside menus
  document.querySelectorAll('[data-action]:not(.menu-entry):not(.tool-btn):not(.halftone-opt):not(.color-swatch)').forEach(el =>
    el.addEventListener('click', () => handleAction(el.dataset.action)));

  // ── File input & drag/drop ────────────────────────────────────────
  document.getElementById('file-input').addEventListener('change', async e => {
    for (const file of e.target.files) await PageManager.queueOp(() => LayerManager.addFromFile(file));
    e.target.value = '';
  });

  document.getElementById('color-sep-input').addEventListener('change', async e => {
    const file = e.target.files[0];
    if (file) await PageManager.queueOp(() => LayerManager.addColorSeparation(file));
    e.target.value = '';
  });

  // ── Import Menu Project: another project zip as layers on this page ──
  document.getElementById('import-project-layers-input')?.addEventListener('change', async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) await LayerManager.importProjectAsLayers(file);
  });

  // ── Project download / upload ─────────────────────────────────────
  document.getElementById('btn-upload-project')?.addEventListener('click', () => {
    document.getElementById('project-import-input').click();
  });

  document.getElementById('project-import-input')?.addEventListener('change', async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const newProjectId = await ProjectIO.importZip(file);
      await loadProjectList();
      await openProject(newProjectId);
    } catch (err) {
      console.error(err);
      alert('Could not open project file: ' + err.message);
    }
  });

  const wrapper = document.getElementById('canvas-wrapper');
  wrapper.addEventListener('dragover', e => e.preventDefault());
  wrapper.addEventListener('drop', async e => {
    e.preventDefault();
    if (!State.project) return;
    for (const file of e.dataTransfer.files)
      if (file.type.startsWith('image/')) await LayerManager.addFromFile(file);
  });

  // ── Paste from clipboard ─────────────────────────────────────────
  document.addEventListener('paste', async e => {
    if (!State.project) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.indexOf('image') === -1) continue;
      const blob = item.getAsFile();
      if (!blob) continue;
      e.preventDefault();
      const file = new File([blob], 'Pasted Image.png', { type: blob.type });
      await LayerManager.addFromFile(file);
      break;
    }
  });

  // ── Keyboard shortcuts ───────────────────────────────────────────
  document.addEventListener('keydown', e => {
    if (['INPUT','TEXTAREA'].includes(e.target.tagName)) return;
    const cmd = e.metaKey || e.ctrlKey;
    if (!cmd) {
      if (e.key === 'v' || e.key === 'V') setToolSafe('select');
      if (e.key === 'b' || e.key === 'B') setToolSafe('mask-draw');
      if (e.key === 'e' || e.key === 'E') setToolSafe('mask-erase');
      if (e.key === 'g' || e.key === 'G') setToolSafe('paint-bucket');
      if (e.key === 'i' || e.key === 'I') setToolSafe('eyedropper');
      if (e.key === 't' || e.key === 'T') setToolSafe('text-line');
      if (e.key === 'r' || e.key === 'R') setToolSafe('shape-rect');
      if (e.key === 'o' || e.key === 'O') UI.setTool('shape-ellipse');
      if (e.key === 'p' || e.key === 'P') UI.setTool('shape-poly');
      if (e.key === 'z' || e.key === 'Z') setToolSafe('zoom');
      return;
    }
    if (e.key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    if ((e.key === 'z' && e.shiftKey) || e.key === 'y') { e.preventDefault(); redo(); }
    if (e.key === 'i') { e.preventDefault(); handleAction('add-image'); }
    if (e.key === 'e') { e.preventDefault(); handleAction('export'); }
    if (e.key === 'd') { e.preventDefault(); handleAction('duplicate-layer'); }
    if (e.key === ']') { e.preventDefault(); handleAction('layer-up'); }
    if (e.key === '[') { e.preventDefault(); handleAction('layer-down'); }
    if (e.key === '=' || e.key === '+') { e.preventDefault(); handleAction('zoom-in'); }
    if (e.key === '-') { e.preventDefault(); handleAction('zoom-out'); }
    if (e.key === '0') { e.preventDefault(); handleAction('zoom-fit'); }
    if (e.key === '1') { e.preventDefault(); handleAction('zoom-100'); }
  });
  document.addEventListener('keydown', e => {
    if (['INPUT','TEXTAREA'].includes(e.target.tagName)) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && !e.metaKey && !e.ctrlKey) {
      if (State.tool === 'select') { e.preventDefault(); handleAction('delete-layer'); }
    }
  });
  document.addEventListener('keydown', e => {
    if (['INPUT','TEXTAREA'].includes(e.target.tagName)) return;
    if (!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)) return;
    if (State.tool !== 'select') return;
    const ids = new Set(State.selectedIds.length ? State.selectedIds : (State.selectedId ? [State.selectedId] : []));
    // Nudge each selected layer's whole transform group — not just its
    // direct links — so a difference-mask's color copy (linked to the
    // mask, which is linked to the base) stays glued to the pair, and
    // image-mask layers follow their base.
    for (const id of [...ids]) {
      const layer = State.layers.find(l => l.id === id);
      if (layer) getScaleGroup(layer).forEach(l => ids.add(l.id));
    }
    if (!ids.size) return;
    e.preventDefault();
    const dist = e.shiftKey ? 10 : 1;
    const dx = e.key === 'ArrowLeft' ? -dist : e.key === 'ArrowRight' ? dist : 0;
    const dy = e.key === 'ArrowUp' ? -dist : e.key === 'ArrowDown' ? dist : 0;
    for (const id of ids) {
      const layer = State.layers.find(l => l.id === id);
      if (!layer) continue;
      pushUndo(snapshotLayer(layer));
      layer.x += dx;
      layer.y += dy;
      DB.saveLayer(layer);
    }
    Renderer.schedule();
  });

  // Zoom tool: mirror Shift in a body class so the cursor flips to zoom-out.
  document.addEventListener('keydown', e => {
    if (e.key === 'Shift') document.body.classList.add('shift-held');
  });
  document.addEventListener('keyup', e => {
    if (e.key === 'Shift') document.body.classList.remove('shift-held');
  });
  window.addEventListener('blur', () => document.body.classList.remove('shift-held'));

  UI.updateBrushPopout();

  // Sidebar resize / collapse handles
  wireSidebars();
}
