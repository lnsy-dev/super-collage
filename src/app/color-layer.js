/* ═══════════════════════════════════════════════════════════════════
   Color Layer — paint bucket tool
   ═══════════════════════════════════════════════════════════════════

   A filling tool that behaves like an ink Mixed paint bucket:

   • The toolbar shows a swatch with the currently mixed ink when the
     tool is active; clicking it (or clicking the active tool button
     again) opens the "Mix Ink" window, which lists every risograph
     color with a coverage slider and simulates their subtractive mix.

   • Clicking the canvas flood-fills the region under the cursor,
     taking the *entire* composite image into account: white areas
     fill to the page edges, colored/black areas likewise. The first
     fill spawns a "Color Layer" tinted with the mixed ink; every
     further bucket click adds its region to that same fill layer,
     growing its bitmap to the union of all filled regions.

   • Double-clicking fills the entire layer (whole page) regardless
     of what is drawn on it.

   • The eyedropper samples the composited page color under the cursor
     (overlapping inks included) and sets the bucket's ink mix to the
     simulated mix that best reproduces it, then hands over to the
     fill bucket.

   The mixed ink is stored in State.bucketColor; per-ink coverage
   (0–100%) lives in State.bucketInks keyed by palette hex.
   ═══════════════════════════════════════════════════════════════════ */

import { State, selectedLayer } from './state.js';
import { RISO_COLORS, DEFAULT_RISO_COLORS, setRisoColors, CANVAS_W, CANVAS_H } from './constants.js';
import { rebuildColorSepLut } from './color-lut.js';
import { Layer } from './layer.js';
import { MaskEngine } from './mask-engine.js';
import { Renderer } from './renderer.js';
import { DB } from './db.js';
import { PageManager } from './page-manager.js';
import { UI } from './ui.js';
import { pushUndoState, pushUndoWithRaster } from './undo.js';
import { hexToRgb, rgbToHex } from '../utils/color.js';
import { applyInkChangeToRecord, replaceInkInPalette, mixInks } from './ink-edit.js';

// The subtractive mix simulation lives in the DOM-free ink-edit module so
// unit tests can exercise it directly; keep it on color-layer's surface.
export { mixInks };

// The composite raster is analyzed at a reduced resolution to keep the
// flood fill fast on 600 dpi pages; the region mask is upscaled onto the
// new layer, so its edges stay soft by a page pixel or two at most.
const ANALYSIS_MAX_DIM = 1600;
// Sum-of-channel-differences tolerated when matching the clicked region
// (so antialiased edges and paper/ink noise still join the region).
const FILL_TOLERANCE = 60;
// A single click fills after this delay; a second click inside the
// window cancels it and the following dblclick does a full-page fill.
const DOUBLE_CLICK_WINDOW = 220;

/** Current mixed ink from the per-ink coverage state. */
export function currentBucketColor() {
  const inks = Object.entries(State.bucketInks)
    .map(([hex, amount]) => ({ hex, amount }));
  return mixInks(inks);
}

/** Active mixed-ink recipe: constituent inks with coverage > 0. */
export function getActiveMixedInks() {
  const out = {};
  for (const [hex, amount] of Object.entries(State.bucketInks || {})) {
    const a = Math.max(0, Math.min(100, Number(amount) || 0));
    if (a > 0) out[hex] = a;
  }
  return out;
}

function inkAmount(hex) {
  return State.bucketInks[hex] ?? 0;
}

/* ─── SWATCH SYNC ─────────────────────────────────────────────────── */

function bucketSwatchEl() {
  return document.getElementById('bucket-color-swatch');
}

/** Keep the toolbar swatch in sync with the mixed ink. */
export function syncBucketSwatch() {
  const el = bucketSwatchEl();
  if (!el) return;
  State.bucketColor = currentBucketColor();
  el.style.background = State.bucketColor;
}

/* ─── MIX INK DIALOG ─────────────────────────────────────────────── */

// Ink naming is mandatory: an empty name field blocks the save with an
// inline crimson border (no extra popup), clearing as soon as the user types.
function bucketInkNameInput() {
  return document.getElementById('bucket-ink-name');
}

export function highlightBucketInkName(on) {
  const input = bucketInkNameInput();
  if (input) input.style.borderColor = on ? 'crimson' : '';
}

function updateMixPreview() {
  const swatch = document.getElementById('bucket-mix-swatch');
  const hexLabel = document.getElementById('bucket-mix-hex');
  const mixed = currentBucketColor();
  State.bucketColor = mixed;
  if (swatch) swatch.style.background = mixed;
  if (hexLabel) hexLabel.textContent = mixed.toUpperCase();
  syncBucketSwatch();
}

function buildInkSliders() {
  const wrap = document.getElementById('bucket-ink-sliders');
  if (!wrap) return;
  wrap.innerHTML = '';
  for (const c of RISO_COLORS) {
    if (c.hex.toUpperCase() === '#FFFFFF') continue; // paper: not an ink
    const row = document.createElement('div');
    row.className = 'bucket-ink-row';
    row.innerHTML =
      `<span class="bucket-ink-swatch" style="background:${c.hex}"></span>` +
      `<span class="bucket-ink-name">${c.name}</span>` +
      `<input type="range" class="bucket-ink-slider" min="0" max="100" step="1"` +
      ` value="${inkAmount(c.hex)}" data-hex="${c.hex}">` +
      `<span class="bucket-ink-val">${inkAmount(c.hex)}%</span>`;
    const slider = row.querySelector('.bucket-ink-slider');
    const val = row.querySelector('.bucket-ink-val');
    slider.addEventListener('input', () => {
      State.bucketInks[c.hex] = Number(slider.value);
      val.textContent = `${slider.value}%`;
      updateMixPreview();
    });
    // Click a swatch to print just that ink: 100% here, 0% everywhere else.
    const swatchEl = row.querySelector('.bucket-ink-swatch');
    swatchEl.style.cursor = 'pointer';
    swatchEl.addEventListener('click', () => {
      for (const other of RISO_COLORS) {
        if (other.hex.toUpperCase() !== '#FFFFFF') State.bucketInks[other.hex] = 0;
      }
      State.bucketInks[c.hex] = 100;
      buildInkSliders();
      updateMixPreview();
    });
    wrap.appendChild(row);
  }
}

export function showBucketMixDialog() {
  // A fresh open always mixes a new ink; editing a saved ink goes through
  // editMixedPaletteInk, which sets editingInkHex after this point.
  editingInkHex = null;
  setMixDialogTitle('Mix Ink');
  const nameInput = bucketInkNameInput();
  if (nameInput) {
    nameInput.value = '';
    highlightBucketInkName(false);
  }
  buildInkSliders();
  document.getElementById('paint-bucket-dialog')?.classList.remove('hidden');
  updateMixPreview();
}

export function hideBucketMixDialog() {
  document.getElementById('paint-bucket-dialog')?.classList.add('hidden');
}

export function resetBucketInks() {
  State.bucketInks = { '#010101': 100 };
  buildInkSliders();
  updateMixPreview();
}

/**
 * The Mix Ink dialog's Cancel button: discard the mixer's pending edits —
 * the sliders write straight through to the live bucket mix, so closing
 * alone would strand them — then close the dialog without saving.
 */
export function cancelBucketMix() {
  editingInkHex = null;
  setMixDialogTitle('Mix Ink');
  resetBucketInks();
  hideBucketMixDialog();
}

/* ─── EDIT A SAVED MIXED INK ────────────────────────────────────────
   Double-clicking a mixed ink in the palette re-opens the Mix Ink
   window pre-loaded with that ink's recipe. While editingInkHex is set,
   the dialog edits the palette entry instead of mixing a new ink:
   Save updates the entry and every layer printing it (see
   updateBucketInkInPalette); Cancel discards the slider edits. */

// Palette hex of the ink being edited, or null when mixing a new one.
let editingInkHex = null;

/** True while the Mix Ink dialog edits an existing palette ink. */
export function isEditingPaletteInk() {
  return editingInkHex !== null;
}

function setMixDialogTitle(title) {
  const el = document.querySelector('#paint-bucket-dialog .dialog-title');
  if (el) el.textContent = title;
}

/**
 * A palette entry is a "mixed ink" when it stores the recipe that
 * produced it (factory colors don't).
 */
function isMixedInkEntry(c) {
  return c.inks && Object.keys(c.inks).length > 0;
}

/**
 * Re-open the Mix Ink dialog pre-loaded with a saved mixed ink's recipe:
 * sliders start at the stored coverages, the name field holds the ink's
 * name, and the title reads "Edit Ink". Saving then updates that palette
 * entry (and every layer printing it) instead of adding a new ink.
 * @param {string} hex - the palette entry's hex (case-insensitive)
 * @returns {boolean} true when the hex is a mixed palette ink and the
 *   dialog was switched into edit mode
 */
export function editMixedPaletteInk(hex) {
  const key = (hex || '').toUpperCase();
  const entry = RISO_COLORS.find(c => c.hex.toUpperCase() === key && isMixedInkEntry(c));
  if (!entry) return false;

  editingInkHex = entry.hex.toUpperCase();
  // Seed the live bucket mix from the stored recipe: the sliders read
  // (and write through to) State.bucketInks.
  State.bucketInks = Object.fromEntries(Object.entries(entry.inks)
    .map(([inkHex, amount]) => [inkHex, amount]));
  setMixDialogTitle('Edit Ink');
  const nameInput = bucketInkNameInput();
  if (nameInput) {
    nameInput.value = entry.name || '';
    highlightBucketInkName(false);
  }
  buildInkSliders();
  document.getElementById('paint-bucket-dialog')?.classList.remove('hidden');
  updateMixPreview();
  return true;
}

/**
 * Save the Mix Ink dialog while it edits an existing palette ink: rename
 * the entry, recompute its hex from the edited recipe, persist both
 * palette stores, and retint every layer (live and on other pages)
 * printing with the ink.
 *
 * @returns {'updated'|'missing-name'|'empty'} 'empty' means the edited
 *   recipe has no inks left (the mix would be blank paper) and nothing
 *   was stored.
 */
async function updateBucketInkInPalette() {
  const nameInput = bucketInkNameInput();
  const name = (nameInput?.value || '').trim();

  // Naming stays mandatory, exactly like saving a new ink.
  if (!name) {
    highlightBucketInkName(true);
    nameInput?.focus();
    return 'missing-name';
  }

  const inks = getActiveMixedInks();
  if (!Object.keys(inks).length) {
    alert('Mix at least one ink.');
    return 'empty';
  }

  const oldHex = editingInkHex;
  const newHex = currentBucketColor().toUpperCase();
  const updated = { name, hex: newHex, pantone: '', inks: { ...inks } };

  // Global setting: persists between projects.
  const setting = await DB.getSetting('risoColors');
  const globalColors = Array.isArray(setting?.value) ? setting.value : DEFAULT_RISO_COLORS.map(c => ({ ...c }));
  const globalColorsNew = replaceInkInPalette(globalColors, oldHex, updated);
  if (globalColorsNew !== globalColors) await DB.putSetting('risoColors', globalColorsNew);

  // Project palette: rides along in downloaded/uploaded project zips.
  let projectColorsChanged = false;
  if (State.project) {
    const projectColorsNew = replaceInkInPalette(State.project.colors || [], oldHex, updated);
    if (projectColorsNew !== (State.project.colors || [])) {
      State.project.colors = projectColorsNew;
      projectColorsChanged = true;
    }
  }

  // Rebuild the effective palette (global minus project hexes + project
  // colors) and apply, exactly like saveBucketInkToPalette.
  const projectHexes = new Set((State.project?.colors || []).map(c => c.hex.toUpperCase()));
  setRisoColors([
    ...globalColorsNew.filter(c => !projectHexes.has(c.hex.toUpperCase())),
    ...(State.project?.colors || []),
  ]);
  rebuildColorSepLut();

  // Retint every layer printing with this ink, live and in stored
  // records, so all instances follow the edit immediately.
  const changedLayers = [];
  for (const l of State.layers) {
    if (applyInkChangeToRecord(l, oldHex, newHex, inks)) {
      l._dirty = true;
      changedLayers.push(l);
    }
  }
  if (State.project?.id) {
    const records = await DB.getByIndex('layers', 'by-project', State.project.id);
    for (const rec of records) {
      if (changedLayers.some(l => l.id === rec.id)) continue;
      if (applyInkChangeToRecord(rec, oldHex, newHex, inks)) await DB.put('layers', rec);
    }
  }
  for (const l of changedLayers) await DB.saveLayer(l);

  if (State.project && projectColorsChanged) {
    await DB.put('projects', { ...State.project, updatedAt: Date.now() });
  }

  UI.refreshColorSwatches();
  UI.refreshProperties();
  UI.refreshLayerList();
  Renderer.schedule();

  // Success: clear the name field (and any highlight) for the next mix.
  if (nameInput) {
    nameInput.value = '';
    highlightBucketInkName(false);
  }
  return 'updated';
}

/* ─── SAVE COLOR ═══════════════════════════════════════════════════ */

/**
 * Add the currently mixed ink to the user's palette. It lands in the
 * global 'risoColors' setting (so it shows up in every project) and in
 * the open project's `colors` (so it round-trips in downloaded project
 * zips), mirroring how Edit Colors persists its palette.
 *
 * @returns {'saved'|'duplicate'|'missing-name'} what happened: 'duplicate'
 *   means the mix hex is already in the palette and nothing was stored.
 */
export async function saveBucketInkToPalette() {
  const nameInput = bucketInkNameInput();
  const name = (nameInput?.value || '').trim();

  // Naming is mandatory: block the save inline (no popup) and persist nothing.
  if (!name) {
    highlightBucketInkName(true);
    nameInput?.focus();
    return 'missing-name';
  }

  const hex = (State.bucketColor || currentBucketColor()).toUpperCase();

  // Already in the palette — nothing to add.
  if (RISO_COLORS.some(c => c.hex.toUpperCase() === hex)) return 'duplicate';

  // Store the active recipe with the color: export decomposes layers that
  // print in this custom ink into exactly these component inks.
  const color = { name, hex, pantone: '', inks: getActiveMixedInks() };

  // Global setting: persists between projects.
  const setting = await DB.getSetting('risoColors');
  const globalColors = Array.isArray(setting?.value) ? setting.value : DEFAULT_RISO_COLORS.map(c => ({ ...c }));
  globalColors.push(color);
  await DB.putSetting('risoColors', globalColors);

  // Project palette: rides along in downloaded/uploaded project zips.
  if (State.project) {
    State.project.colors = [...(State.project.colors || []), { ...color, inks: { ...color.inks } }];
    await DB.put('projects', { ...State.project, updatedAt: Date.now() });
  }

  // Rebuild the effective palette (global minus project hexes + project
  // colors) and apply, exactly like loadEffectivePalette + Edit Colors.
  const projectHexes = new Set((State.project?.colors || []).map(c => c.hex.toUpperCase()));
  setRisoColors([
    ...globalColors.filter(c => !projectHexes.has(c.hex.toUpperCase())),
    ...(State.project?.colors || []),
  ]);
  rebuildColorSepLut();
  UI.refreshColorSwatches();
  UI.refreshProperties();
  Renderer.schedule();

  // Success: clear the name field (and any highlight) for the next mix.
  if (nameInput) {
    nameInput.value = '';
    highlightBucketInkName(false);
  }

  return 'saved';
}

/**
 * The Mix Ink dialog's primary button: in mix mode, save the mixed ink
 * under its name as a new palette entry; in edit mode (opened by
 * double-clicking a mixed ink), update that entry and every layer
 * printing it. Naming is mandatory, so a blocked save (missing name)
 * keeps the dialog open; a duplicate mix closes it unchanged.
 */
export async function saveInkMix() {
  const result = editingInkHex
    ? await updateBucketInkInPalette()
    : await saveBucketInkToPalette();
  if (result === 'missing-name' || result === 'empty') return;
  editingInkHex = null;
  setMixDialogTitle('Mix Ink');
  hideBucketMixDialog();
}

/* ─── FLOOD FILL ─────────────────────────────────────────────────── */

/**
 * Render the whole page composite (paper + every visible layer) at a
 * reduced resolution and flood-fill from the page-space seed point.
 * @returns {{scale:number, w:number, h:number, fill:FloodFillResult}|null}
 */
async function analyzeRegion(pageX, pageY) {
  const scale = Math.min(1, ANALYSIS_MAX_DIM / Math.max(CANVAS_W, CANVAS_H));
  const w = Math.round(CANVAS_W * scale), h = Math.round(CANVAS_H * scale);
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  // skipCulling + zoom=scale: drawLayers scales layer page coordinates by the
  // zoom factor, so at zoom = scale the composite is exactly the page rendered
  // into an (w x h) raster — page point p maps to pixel p * scale.
  await Renderer.drawLayers(ctx, State.layers, w, h, scale, true);
  const data = ctx.getImageData(0, 0, w, h).data;

  const sx = Math.round(pageX * scale), sy = Math.round(pageY * scale);
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return null;

  const fill = floodFill(data, w, h, sx, sy, FILL_TOLERANCE);
  return fill ? { scale, w, h, fill } : null;
}

/**
 * 4-neighbour flood fill over the composite raster.
 * @returns {{inside:Uint8Array, minx,maxx,miny,maxy}|null}
 */
function floodFill(data, w, h, sx, sy, tolerance) {
  const seed = (sy * w + sx) * 4;
  const tr = data[seed], tg = data[seed + 1], tb = data[seed + 2];

  const match = i => {
    const p = i * 4;
    return Math.abs(data[p] - tr) + Math.abs(data[p + 1] - tg) + Math.abs(data[p + 2] - tb) <= tolerance;
  };

  const inside = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let sp = 0, minx = sx, maxx = sx, miny = sy, maxy = sy;

  stack[sp++] = sy * w + sx;
  inside[sy * w + sx] = 1;
  while (sp > 0) {
    const i = stack[--sp];
    const x = i % w, y = (i / w) | 0;
    if (x < minx) minx = x; else if (x > maxx) maxx = x;
    if (y < miny) miny = y; else if (y > maxy) maxy = y;
    if (x > 0 && !inside[i - 1] && match(i - 1))          { inside[i - 1] = 1; stack[sp++] = i - 1; }
    if (x < w - 1 && !inside[i + 1] && match(i + 1))      { inside[i + 1] = 1; stack[sp++] = i + 1; }
    if (y > 0 && !inside[i - w] && match(i - w))          { inside[i - w] = 1; stack[sp++] = i - w; }
    if (y < h - 1 && !inside[i + w] && match(i + w))      { inside[i + w] = 1; stack[sp++] = i + w; }
  }
  return { inside, minx, maxx, miny, maxy };
}

/**
 * Build the region bitmap: black inside the filled region, white outside.
 * ImageProcessor.colorize turns the black pixels into the layer's ink
 * color and drops the white ones, so the layer renders as exactly the
 * filled shape. Over an existing fill layer it is drawn with 'multiply',
 * which unions the ink (old black stays black, new ink inks).
 */
function buildRegionCanvas(regionPixels, bw, bh) {
  const canvas = new OffscreenCanvas(bw, bh);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(bw, bh);
  const d = img.data;
  for (let i = 0; i < regionPixels.length; i++) {
    const p = i * 4;
    if (regionPixels[i]) { d[p] = 0; d[p + 1] = 0; d[p + 2] = 0; d[p + 3] = 255; }
    else                 { d[p] = 255; d[p + 1] = 255; d[p + 2] = 255; d[p + 3] = 255; }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/**
 * The fill layer currently receiving bucket clicks: the selected layer,
 * when it is one we created with this tool.
 */
function findFillColorLayer() {
  const sel = selectedLayer();
  if (sel && sel.isColorFill && !sel.locked && sel._originalCanvas) return sel;
  return null;
}

/**
 * Add the fill region to an existing Color Layer: the layer bitmap grows
 * to the union bounding box, keeps its pixels, and gains the new ink
 * inside the region (holes in the old fill stay holes, untouched).
 */
function mergeIntoFillLayer(layer, region) {
  // Page-space bounding boxes: the layer's current content vs the new fill.
  const lx = layer.x, ly = layer.y, lw = layer.width, lh = layer.height;
  const ux = Math.min(lx, region.pageX), uy = Math.min(ly, region.pageY);
  const ur = Math.max(lx + lw, region.pageX + region.pageW);
  const ub = Math.max(ly + lh, region.pageY + region.pageH);
  const uw = ur - ux, uh = ub - uy;
  // New natural bitmap spans the union at the analysis scale.
  const natW = Math.max(1, Math.round(uw * region.scale));
  const natH = Math.max(1, Math.round(uh * region.scale));
  const canvas = new OffscreenCanvas(natW, natH);
  const ctx = canvas.getContext('2d');
  // Existing ink, scaled into place within the union.
  ctx.drawImage(layer._originalCanvas,
    (lx - ux) / uw * natW, (ly - uy) / uh * natH,
    lw / uw * natW, lh / uh * natH);
  // New ink via multiply: white (paper) in the region mask is a no-op,
  // black (ink) inks the pixel — the union of both fills.
  ctx.globalCompositeOperation = 'multiply';
  ctx.drawImage(region.canvas,
    (region.pageX - ux) / uw * natW, (region.pageY - uy) / uh * natH,
    region.pageW / uw * natW, region.pageH / uh * natH);
  ctx.globalCompositeOperation = 'source-over';

  layer._originalCanvas = canvas;
  layer.x = ux; layer.y = uy; layer.width = uw; layer.height = uh;
  layer.naturalWidth = natW; layer.naturalHeight = natH;
  layer.color = State.bucketColor;
  layer.mixedInks = getActiveMixedInks();
  layer._dirty = true;
}

function mixedInksEqual(a, b) {
  const ka = Object.keys(a || {}).filter(k => (a[k] || 0) > 0).sort();
  const kb = Object.keys(b || {}).filter(k => (b[k] || 0) > 0).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return false;
    if (Number(a[ka[i]]) !== Number(b[kb[i]])) return false;
  }
  return true;
}

/**
 * Place a flood-filled region: merges into the selected Color Layer when
 * there is one using the same mixed ink, otherwise creates a new one.
 * @param {{scale:number, pageX:number, pageY:number, pageW:number, pageH:number,
 *           regionPixels:Uint8Array}} region
 */
async function commitFill(region) {
  // One region bitmap is shared by both paths.
  const canvas = buildRegionCanvas(region.regionPixels.pixels, region.regionPixels.bw, region.regionPixels.bh);
  region = { ...region, canvas };
  const target = findFillColorLayer();
  const activeInks = getActiveMixedInks();
  const sameInk = target && (
    target.mixedInks
      ? mixedInksEqual(target.mixedInks, activeInks)
      : target.color === State.bucketColor
  );
  if (sameInk) {
    pushUndoWithRaster(target);
    mergeIntoFillLayer(target, region);
    await DB.put('layers', target.toRecord());
    await DB.put('imageBlobs', { layerId: target.id, blob: await target._originalCanvas.convertToBlob({ type: 'image/png' }) });
    await PageManager.saveActivePage();
    UI.refreshProperties();
    Renderer.schedule();
    return target;
  }
  pushUndoState();
  const layer = buildColorLayer(region);
  await commitColorLayer(layer);
  return layer;
}

/**
 * Build a new "Color Layer" showing exactly the filled region.
 */
function buildColorLayer(region) {
  const layer = new Layer({
    name: 'Color Layer',
    isColorFill: true,
    x: region.pageX, y: region.pageY, width: region.pageW, height: region.pageH,
    naturalWidth: region.bw, naturalHeight: region.bh,
    color: State.bucketColor,
    mixedInks: getActiveMixedInks(),
  });
  layer._originalCanvas = region.canvas;
  MaskEngine.initMask(layer);
  return layer;
}

async function commitColorLayer(layer) {
  State.layers.push(layer);
  State.selectedId = layer.id;
  State.selectedIds = [layer.id];

  await DB.put('layers', layer.toRecord());
  await DB.put('imageBlobs', { layerId: layer.id, blob: await layer._originalCanvas.convertToBlob({ type: 'image/png' }) });
  await DB.put('maskBlobs', { layerId: layer.id, blob: await layer._maskCanvas.convertToBlob({ type: 'image/png' }) });
  await PageManager.saveActivePage();

  document.getElementById('no-layer-msg').style.display = 'none';
  UI.refreshLayerList();
  UI.refreshProperties();
  Renderer.schedule();
}

let fillBusy = false;
let queuedFullFill = false;
let fillQueue = Promise.resolve();

function enqueueFill(task) {
  const run = async () => {
    fillBusy = true;
    try {
      await task();
    } finally {
      fillBusy = false;
    }
  };
  fillQueue = fillQueue.then(run, run);
  return fillQueue;
}

/** Flood-fill the region under the click and place it on a Color Layer. */
export async function fillRegionAtPage(pageX, pageY) {
  if (!State.project) return;
  if (pageX < 0 || pageY < 0 || pageX >= CANVAS_W || pageY >= CANVAS_H) return;
  return enqueueFill(async () => {
    // A double-click requested a full fill while this region fill was queued/running.
    if (queuedFullFill) {
      queuedFullFill = false;
      await doFillEntireLayer();
      return;
    }
    try {
      const result = await analyzeRegion(pageX, pageY);
      if (!result) return;
      const { scale, fill, w: aw } = result;
      const minx = fill.minx, miny = fill.miny;
      const bw = fill.maxx - minx + 1, bh = fill.maxy - miny + 1;
      // Extract the bbox sub-rectangle of the region mask.
      const regionPixels = new Uint8Array(bw * bh);
      for (let y = 0; y < bh; y++) {
        regionPixels.set(fill.inside.subarray((miny + y) * aw + minx, (miny + y) * aw + minx + bw), y * bw);
      }
      await commitFill({
        scale,
        pageX: Math.round(minx / scale), pageY: Math.round(miny / scale),
        pageW: Math.round(bw / scale), pageH: Math.round(bh / scale),
        bw, bh,
        regionPixels: { pixels: regionPixels, bw, bh },
      });
    } catch (err) {
      console.error('Color Layer fill failed:', err);
    }
  });
}

async function doFillEntireLayer() {
  const scale = Math.min(1, ANALYSIS_MAX_DIM / Math.max(CANVAS_W, CANVAS_H));
  const bw = Math.round(CANVAS_W * scale), bh = Math.round(CANVAS_H * scale);
  // Solid ink over the whole page (colorize turns it all into the ink color).
  const regionPixels = new Uint8Array(bw * bh).fill(1);
  await commitFill({
    scale,
    pageX: 0, pageY: 0,
    pageW: Math.round(CANVAS_W), pageH: Math.round(CANVAS_H),
    bw, bh,
    regionPixels: { pixels: regionPixels, bw, bh },
  });
}

/** Fill the entire layer (whole page) regardless of what is drawn on it. */
export async function fillEntireLayer() {
  if (!State.project) return;
  // If another fill is in-flight (e.g. a region fill that just started),
  // mark the full-fill intent so it runs as soon as the queue is free
  // instead of being dropped — important for fast double-click gestures.
  if (fillBusy) {
    queuedFullFill = true;
    return fillQueue.catch(() => {});
  }
  queuedFullFill = false;
  return enqueueFill(async () => {
    queuedFullFill = false;
    try {
      await doFillEntireLayer();
    } catch (err) {
      console.error('Color Layer fill-all failed:', err);
    }
  });
}

/* ─── EYEDROPPER ────────────────────────────────────────────────────
   Samples the composited page color under the cursor (the same white
   paper + multiply stack the flood fill sees, so two overlapping inks
   sample as their combined printed color) and fits a per-ink coverage
   mix that reproduces it, including partial-coverage shading. */

/**
 * Render the composite page at the analysis scale and return the color
 * at the page-space point, as '#RRGGBB'.
 */
export async function sampleColorAtPage(pageX, pageY) {
  if (!State.project) return null;
  if (pageX < 0 || pageY < 0 || pageX >= CANVAS_W || pageY >= CANVAS_H) return null;
  const scale = Math.min(1, ANALYSIS_MAX_DIM / Math.max(CANVAS_W, CANVAS_H));
  const w = Math.round(CANVAS_W * scale), h = Math.round(CANVAS_H * scale);
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  await Renderer.drawLayers(ctx, State.layers, w, h, scale, true);
  const sx = Math.max(0, Math.min(w - 1, Math.round(pageX * scale)));
  const sy = Math.max(0, Math.min(h - 1, Math.round(pageY * scale)));
  const d = ctx.getImageData(sx, sy, 1, 1).data;
  return rgbToHex(d[0], d[1], d[2]);
}

/**
 * Fit per-ink coverages (0-100, integers) whose simulated mix best
 * reproduces the given color. The mix is multiplicative per channel, so
 * the inverse is not unique, and greedy per-coordinate search gets
 * trapped in local basins (e.g. trading aqua against black). Instead:
 * enumerate every subset of ≤3 inks (3 output channels ⇒ no exact mix
 * needs more), seed each subset from its coverage corners, and refine
 * by coordinate descent within the subset. Any mix built from ≤3 inks —
 * including partial-coverage shading — is found exactly this way;
 * otherwise the closest subset wins. Ties prefer fewer inks.
 * @returns {{hex: string, inks: Object<string, number>}}
 */
export function fitInksToColor(hex, palette = RISO_COLORS) {
  const { r, g, b } = hexToRgb(hex);
  const target = [r, g, b];
  const inks = (palette || RISO_COLORS)
    .filter(c => c.hex.toUpperCase() !== '#FFFFFF')
    .map(c => {
      const { r, g, b } = hexToRgb(c.hex);
      return { hex: c.hex, rgb: [r, g, b] };
    });
  const n = inks.length;

  const mixCost = cov => {
    let err = 0;
    for (let k = 0; k < 3; k++) {
      let v = 255;
      for (let i = 0; i < n; i++) {
        const a = cov[i] / 100;
        if (a > 0) v *= 1 - a * (1 - inks[i].rgb[k] / 255);
      }
      err += (v - target[k]) * (v - target[k]);
    }
    return err;
  };

  // Greedy 1D refinement of each coverage in the subset; clamped to [0, 100].
  const descend = (cov, idxs) => {
    let best = mixCost(cov);
    let step = 50;
    while (step >= 1) {
      let improved = true;
      while (improved) {
        improved = false;
        for (const i of idxs) {
          for (const dir of [1, -1]) {
            const old = cov[i];
            const nv = Math.max(0, Math.min(100, old + dir * step));
            if (nv === old) continue;
            cov[i] = nv;
            const err = mixCost(cov);
            if (err < best - 1e-9) { best = err; improved = true; }
            else cov[i] = old;
          }
        }
      }
      step = step > 2 ? Math.round(step / 2) : step - 1;
    }
    return best;
  };

  let bestErr = Infinity;
  let bestCov = new Array(n).fill(0);
  const consider = cov => {
    // Tiny sparsity bonus: prefer fewer inks when errors tie.
    const err = mixCost(cov) + 0.01 * cov.filter(v => v > 0).length;
    if (err < bestErr) { bestErr = err; bestCov = cov.slice(); }
  };

  for (let mask = 0; mask < (1 << n); mask++) {
    // Subset size ≤ 3: three output channels never need more inks.
    let size = 0;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) size++;
    if (size > 3) continue;
    const idxs = [];
    for (let i = 0; i < n; i++) if (mask & (1 << i)) idxs.push(i);
    // Coverage corners of the subset as seeds.
    for (let combo = 0; combo < (1 << idxs.length); combo++) {
      const cov = new Array(n).fill(0);
      idxs.forEach((ix, j) => { if (combo & (1 << j)) cov[ix] = 100; });
      descend(cov, idxs);
      consider(cov);
      if (mixCost(cov) < 1e-9) { mask = 1 << n; break; } // exact fit found
    }
  }

  const inksOut = {};
  inks.forEach((ink, i) => { inksOut[ink.hex] = Math.round(bestCov[i]); });
  const achieved = mixInks(Object.entries(inksOut).map(([h, amount]) => ({ hex: h, amount })));
  return { hex: achieved, inks: inksOut };
}

/** Apply a fitted mix to the bucket state, swatches, and open mixer UI. */
function applyInks(inks) {
  State.bucketInks = inks;
  updateMixPreview();
  buildInkSliders();
}

/**
 * Eyedropper: sample the composite color at the page point and set the
 * bucket's ink mix to the closest simulated mix. Keeps the current tool;
 * the caller decides whether to hand over to the fill bucket.
 */
export async function pickInkAtPage(pageX, pageY) {
  try {
    const hex = await sampleColorAtPage(pageX, pageY);
    if (!hex) return null;
    const fit = fitInksToColor(hex);
    applyInks(fit.inks);
    return fit;
  } catch (err) {
    console.error('Eyedropper failed:', err);
    return null;
  }
}

/* ─── INPUT SCHEDULING ──────────────────────────────────────────────
   A single click must fill its region, but the second click of a
   double-click must not (the dblclick handler promotes it to a full
   layer fill instead). Each pointerdown (re)schedules the region fill
   DOUBLE_CLICK_WINDOW ahead; a fast second click replaces it, and
   onDoubleClick cancels the pending fill before filling everything. */

let pendingClickTimer = null;

export function onBucketPointerDown(pageX, pageY) {
  if (pendingClickTimer) clearTimeout(pendingClickTimer);
  pendingClickTimer = setTimeout(() => {
    pendingClickTimer = null;
    fillRegionAtPage(pageX, pageY);
  }, DOUBLE_CLICK_WINDOW);
}

export function onBucketDoubleClick() {
  if (pendingClickTimer) {
    clearTimeout(pendingClickTimer);
    pendingClickTimer = null;
  }
  fillEntireLayer();
}

/** Drop a still-pending region fill (e.g. when the tool switches). */
export function cancelBucketPending() {
  if (pendingClickTimer) {
    clearTimeout(pendingClickTimer);
    pendingClickTimer = null;
  }
}

/** Namespace for e2e tests and external wiring. */
export const BucketTool = {
  onPointerDown: onBucketPointerDown,
  onDoubleClick: onBucketDoubleClick,
  cancelPending: cancelBucketPending,
  showMixDialog: showBucketMixDialog,
  hideMixDialog: hideBucketMixDialog,
  syncSwatch: syncBucketSwatch,
  fillRegionAtPage,
  fillEntireLayer,
  pickInk: pickInkAtPage,
  fitInksToColor,
  sampleColorAtPage,
  isEditingPaletteInk,
  editInk: editMixedPaletteInk,
};

// Paint the toolbar swatch with the initial ink on load.
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', syncBucketSwatch, { once: true });
} else {
  syncBucketSwatch();
}
