/* ═══════════════════════════════════════════════════════════════════
   Actions
   ═══════════════════════════════════════════════════════════════════ */

import { State, selectedLayer } from './state.js';
import { UI } from './ui.js';
import { Renderer } from './renderer.js';
import { LayerManager } from './layer-manager.js';
import { Layer } from './layer.js';
import { MaskEngine } from './mask-engine.js';
import { undo, redo, pushUndo, snapshotLayer, pushUndoGroup, pushUndoState } from './undo.js';
import { showProjectDialog, showExportDialog, showCompositeExportDialog } from './project-manager.js';
import { ProjectIO } from './project-io.js';
import { showScreentoneDialog } from './screentone-manager.js';
import { CANVAS_W, CANVAS_H, setCanvasSize, RISO_COLORS, DEFAULT_RISO_COLORS, setRisoColors } from './constants.js';
import { preserveInkRecipes } from './ink-edit.js';
import { rebuildColorSepLut } from './color-lut.js';
import { DB } from './db.js';
import { PageManager } from './page-manager.js';
import { projectGridUnit, pxToGridUnit, gridUnitToPx, formatGridUnitValue, unitLabel } from './grid-units.js';
import { computeViewUnits, findUnitForPage } from './spread-manager.js';
import { getPaintGroup, getScaleGroup, linkLayers, unlinkLayers, allSelectedAreLinked, areDifferenceMaskPair } from './layer-link-utils.js';
import { generateOutline } from './outline.js';
import { isTwoToneShape } from './shape-utils.js';
import { selectedLayers, alignedPositions } from './layout-align.js';

function updateViewMenuLabels() {
  document.getElementById('menu-toggle-margins').textContent = State.showMargins ? 'Hide Margins' : 'View Margins';
  document.getElementById('menu-toggle-grid').textContent = State.showGrid ? 'Hide Grid' : 'View Grid';
  const v = document.getElementById('menu-toggle-center-v');
  if (v) v.textContent = State.showVerticalCenter ? 'Hide Vertical Center' : 'View Vertical Center';
  const h = document.getElementById('menu-toggle-center-h');
  if (h) h.textContent = State.showHorizontalCenter ? 'Hide Horizontal Center' : 'View Horizontal Center';
}

function showMarginsDialog() {
  const m = State.margins;
  document.getElementById('margin-top').value = (m.top / 600).toFixed(3).replace(/\.?0+$/, '');
  document.getElementById('margin-right').value = (m.right / 600).toFixed(3).replace(/\.?0+$/, '');
  document.getElementById('margin-bottom').value = (m.bottom / 600).toFixed(3).replace(/\.?0+$/, '');
  document.getElementById('margin-left').value = (m.left / 600).toFixed(3).replace(/\.?0+$/, '');
  document.getElementById('margins-dialog').classList.remove('hidden');
}

function showGridDialog() {
  const unit = projectGridUnit(State.project);
  const input = document.getElementById('grid-size');
  input.value = formatGridUnitValue(pxToGridUnit(State.grid.size, unit));
  if (unit === 'metric') {
    input.step = '0.1';
    input.min = '0.1';
    input.max = '25';
  } else {
    input.step = '0.125';
    input.min = '0.0625';
    input.max = '10';
  }
  const label = document.getElementById('grid-size-unit');
  if (label) label.textContent = unitLabel(unit);
  const radios = document.querySelectorAll('input[name="grid-type"]');
  radios.forEach(r => r.checked = r.value === State.grid.type);
  document.getElementById('grid-dialog').classList.remove('hidden');
}

export function applyMargins() {
  const toPx = v => Math.max(0, Math.round((parseFloat(v) || 0) * 600));
  State.margins = {
    top: toPx(document.getElementById('margin-top').value),
    right: toPx(document.getElementById('margin-right').value),
    bottom: toPx(document.getElementById('margin-bottom').value),
    left: toPx(document.getElementById('margin-left').value),
  };
  PageManager.saveViewSettings();
  Renderer.schedule();
}

export function applyGrid() {
  const unit = projectGridUnit(State.project);
  const raw = parseFloat(document.getElementById('grid-size').value);
  const fallback = unit === 'metric' ? 0.5 : 0.25;
  const sizePx = gridUnitToPx(Number.isFinite(raw) ? raw : fallback, unit);
  State.grid.size = Math.max(1, Math.round(sizePx || gridUnitToPx(fallback, unit)));
  const typeRadio = document.querySelector('input[name="grid-type"]:checked');
  State.grid.type = typeRadio?.value === 'isometric' ? 'isometric' : 'standard';
  PageManager.saveViewSettings();
  Renderer.schedule();
}

export { updateViewMenuLabels, showMarginsDialog, showGridDialog };

/* ═══════════════════════════════════════════════════════════════════
   COLOR MANAGER
   ═══════════════════════════════════════════════════════════════════ */

let _colorManagerOriginal = [];

function normalizeHex(hex) {
  return (hex || '').toUpperCase();
}

function replaceColorsInRecord(rec, hexMap) {
  let changed = false;
  const replace = hex => {
    const key = normalizeHex(hex);
    if (hexMap.has(key)) {
      changed = true;
      return hexMap.get(key);
    }
    return hex;
  };

  if (rec.color) rec.color = replace(rec.color);
  if (rec.gradient?.stops) {
    for (const stop of rec.gradient.stops) stop.color = replace(stop.color);
  }
  if (rec.pattern) {
    rec.pattern.color1 = replace(rec.pattern.color1);
    rec.pattern.color2 = replace(rec.pattern.color2);
  }
  if (rec.separationColors) {
    rec.separationColors = rec.separationColors.map(replace);
  }
  return changed;
}

async function updateLayerColorsForPaletteChange(hexMap) {
  if (!hexMap.size) return;

  // Update in-memory layers on the active page.
  for (const layer of State.layers) {
    const changed = replaceColorsInRecord(layer, hexMap);
    if (changed) {
      layer._dirty = true;
      await DB.saveLayer(layer);
    }
  }

  // Update all other layer records in the current project.
  if (State.project?.id) {
    const records = await DB.getByIndex('layers', 'by-project', State.project.id);
    for (const rec of records) {
      if (State.layers.some(l => l.id === rec.id)) continue;
      const changed = replaceColorsInRecord(rec, hexMap);
      if (changed) await DB.put('layers', rec);
    }
  }
}

function buildColorManagerRow(color) {
  const row = document.createElement('div');
  row.className = 'color-manager-row';
  row.dataset.originalHex = color.hex;
  row.innerHTML = `
    <input type="text" class="mac-input color-manager-name" value="${color.name}" placeholder="Name">
    <input type="color" class="color-manager-color" value="${color.hex}">
    <button class="mac-btn color-manager-remove" title="Remove color">✕</button>
  `;
  wireColorManagerNameInput(row);
  return row;
}

// Color naming is mandatory: an empty name blocks OK with an inline crimson
// border (no extra popup), clearing as soon as the user types in that row.
function wireColorManagerNameInput(row) {
  const input = row.querySelector('.color-manager-name');
  input?.addEventListener('input', () => { if (input) input.style.borderColor = ''; });
}

export async function showColorManagerDialog() {
  const dialog = document.getElementById('color-manager-dialog');
  const list = document.getElementById('color-manager-list');
  if (!dialog || !list) return;

  _colorManagerOriginal = RISO_COLORS.map(c => ({ ...c }));
  list.innerHTML = '';

  for (const color of _colorManagerOriginal) {
    list.appendChild(buildColorManagerRow(color));
  }

  // Fresh rows start without any invalid-name highlight.
  for (const input of list.querySelectorAll('.color-manager-name')) {
    input.style.borderColor = '';
  }

  dialog.classList.remove('hidden');
}

// Restore the Edit Colors dialog rows to the factory default palette.
// The user must click OK to apply the reset (Cancel keeps current colors).
export function resetColorManagerToDefaults() {
  const list = document.getElementById('color-manager-list');
  if (!list) return;
  list.innerHTML = '';
  for (const color of DEFAULT_RISO_COLORS) {
    list.appendChild(buildColorManagerRow({ ...color }));
  }
}

export function hideColorManagerDialog() {
  document.getElementById('color-manager-dialog')?.classList.add('hidden');
}

export async function applyColorManagerChanges() {
  const list = document.getElementById('color-manager-list');
  const rows = list.querySelectorAll('.color-manager-row');
  const newColors = [];
  const hexMap = new Map();

  // Naming is mandatory: block the whole apply while any row's name is blank
  // (highlight offenders inline, keep the dialog open, persist nothing).
  const unnamedRows = [...rows].filter(row => !row.querySelector('.color-manager-name').value.trim());
  if (unnamedRows.length > 0) {
    for (const row of unnamedRows) {
      const input = row.querySelector('.color-manager-name');
      input.style.borderColor = 'crimson';
    }
    alert('Every color needs a name.');
    return false;
  }

  for (const row of rows) {
    const name = row.querySelector('.color-manager-name').value.trim();
    const hex = normalizeHex(row.querySelector('.color-manager-color').value);
    const color = { name, hex, pantone: '' };

    newColors.push(color);

    const orig = normalizeHex(row.dataset.originalHex || '');
    if (orig && orig !== hex) hexMap.set(orig, hex);
  }

  // Mixed-ink recipes survive an Edit Colors apply when the entry's hex
  // is unchanged (the manager edits name/hex only); a re-tinted mixed
  // ink becomes a plain color, as its recipe no longer matches.
  const colorsWithRecipes = preserveInkRecipes(newColors, _colorManagerOriginal);

  const printableCount = newColors.filter(c => c.hex !== '#FFFFFF').length;
  if (printableCount === 0) {
    alert('At least one printable color is required.');
    return false;
  }
  // No upper cap: the separation LUT is dynamic now, so any number of
  // inks works — a mixed color separates into overlapping ink plates
  // that blend back into it when printed.

  // The whole edited palette is scoped to the current project (or the global
  // fallback when no project is open). No per-project/global split anymore.
  if (State.project) {
    State.project.colors = colorsWithRecipes;
    await DB.put('projects', { ...State.project, updatedAt: Date.now() });
  } else {
    await DB.putSetting('risoColors', colorsWithRecipes);
  }

  setRisoColors(colorsWithRecipes);
  rebuildColorSepLut();
  await updateLayerColorsForPaletteChange(hexMap);

  UI.refreshColorSwatches();
  UI.refreshProperties();
  UI.refreshLayerList();
  Renderer.schedule();
  hideColorManagerDialog();
  return true;
}

export async function addColorManagerRow() {
  const list = document.getElementById('color-manager-list');
  if (!list) return;
  const row = document.createElement('div');
  row.className = 'color-manager-row';
  row.dataset.originalHex = '';
  row.innerHTML = `
    <input type="text" class="mac-input color-manager-name" value="New Color" placeholder="Name">
    <input type="color" class="color-manager-color" value="#000000">
    <button class="mac-btn color-manager-remove" title="Remove color">✕</button>
  `;
  wireColorManagerNameInput(row);
  list.appendChild(row);
  const nameInput = row.querySelector('.color-manager-name');
  nameInput.focus();
  // Select the "New Color" default so typing replaces it outright.
  nameInput.select();
}

/**
 * "+" button in the palette view: opens the ink selection (Color Manager)
 * with a fresh editable row pre-appended, so a new ink is picked through the
 * manager.
 */
export async function showColorManagerAddRow() {
  await showColorManagerDialog();
  await addColorManagerRow();
}

// Rotate the whole page (canvas + all art) by delta degrees (-90 or 90).
// The canvas dimensions are swapped and every layer's center is rotated
// around the page center so the art stays pinned to the page.
function rotatePageArt(delta) {
  const oldW = CANVAS_W, oldH = CANVAS_H;
  setCanvasSize(oldH, oldW);
  for (const layer of State.layers) {
    pushUndo(snapshotLayer(layer));
    const cx = layer.x + layer.width / 2;
    const cy = layer.y + layer.height / 2;
    let newCx, newCy;
    if (delta > 0) {
      // 90° clockwise around the page center.
      newCx = oldH - cy;
      newCy = cx;
    } else {
      // 90° counter-clockwise around the page center.
      newCx = cy;
      newCy = oldW - cx;
    }
    layer.x = newCx - layer.width / 2;
    layer.y = newCy - layer.height / 2;
    layer.rotation = ((layer.rotation + delta) % 360 + 360) % 360;
    layer._dirty = true;
    DB.saveLayer(layer);
  }
}

export async function handleAction(action, value = null) {
  const layer = selectedLayer();
  switch (action) {
    case 'add-image':     document.getElementById('file-input').click(); break;
    case 'add-screentone': showScreentoneDialog(); break;
    case 'add-text': {
      // Drop a single line of text at the page center and edit in place.
      const { CANVAS_W, CANVAS_H } = await import('./constants.js');
      const w = Math.min(CANVAS_W, 1200);
      const h = 150;
      const newLayer = await LayerManager.addText('', Math.round((CANVAS_W - w) / 2), Math.round((CANVAS_H - h) / 2), w, h, { textMode: 'line' });
      const { TextEditor } = await import('./text-editor.js');
      UI.setTool('select');
      await TextEditor.beginEdit(newLayer, { isNew: true });
      break;
    }
    case 'import-color-separation': document.getElementById('color-sep-input').click(); break;
    case 'import-menu-project': document.getElementById('import-project-layers-input').click(); break;
    case 'delete-layer': {
      const toDelete = State.selectedIds.length ? [...State.selectedIds] : (layer ? [layer.id] : []);
      if (toDelete.length) await LayerManager.deleteMany(toDelete);
      break;
    }
    case 'duplicate-layer': if (layer) await LayerManager.duplicate(layer.id); break;
    case 'link-layers': {
      if (State.selectedIds.length < 2) break;
      const layers = State.selectedIds
        .map(id => State.layers.find(l => l.id === id))
        .filter(Boolean);
      if (layers.length < 2) break;
      const unlink = allSelectedAreLinked(State.selectedIds);
      for (const l of layers) pushUndo(snapshotLayer(l));
      for (let i = 0; i < layers.length; i++) {
        for (let j = i + 1; j < layers.length; j++) {
          if (unlink) unlinkLayers(layers[i], layers[j]);
          else linkLayers(layers[i], layers[j]);
        }
      }
      for (const l of layers) await DB.saveLayer(l);
      UI.refreshLayerList();
      UI.refreshProperties();
      Renderer.schedule();
      break;
    }
    case 'merge-layers':
      if (State.selectedIds.length >= 2) await LayerManager.merge(State.selectedIds);
      break;
    case 'generate-outline':
      if (layer) await generateOutline(layer.id);
      break;
    case 'flatten-layer':
      // Flatten mutates layer state in place; any unexpected canvas
      // allocation failure (e.g. a layer resized past the browser's
      // canvas envelope) must not surface as an uncaught rejection that
      // kills the page's error state — log it and leave the layer alone.
      if (layer) {
        try { await LayerManager.flatten(layer.id); }
        catch (e) { console.error('flatten failed:', e); }
      }
      break;
    case 'split-color-separation':
      if (layer?.isColorSeparation) await LayerManager.splitColorSeparation(layer.id);
      else if (isTwoToneShape(layer)) await LayerManager.splitTwoToneShape(layer.id);
      else if (layer?.importedGroupId) await LayerManager.splitImportedProject(layer.id);
      break;
    case 'layer-up':   if (layer) LayerManager.move(layer.id, 1);  break;
    case 'layer-down': if (layer) LayerManager.move(layer.id, -1); break;
    case 'flip-h':
    case 'flip-v': {
      // Reflect in screen space: mirror across the vertical/horizontal
      // axis through the layer's center as seen on screen. Since the
      // renderer composes rotate-then-flip, we negate rotation so the
      // mirror axis stays upright for a rotated layer. Linked layers
      // reflect with the primary — the same op on every member of the
      // scale group, plus each member's center mirrored across the
      // primary's axis — so a difference-mask's mask and color copy
      // stay glued to their base.
      const primary = layer;
      if (!primary) break;
      const group = [primary, ...getScaleGroup(primary)];
      for (const l of group) pushUndo(snapshotLayer(l));
      const axisX = primary.x + primary.width / 2;
      const axisY = primary.y + primary.height / 2;
      const horizontal = action === 'flip-h';
      for (const l of group) {
        const cx = l.x + l.width / 2;
        const cy = l.y + l.height / 2;
        l.rotation = -l.rotation;
        if (horizontal) {
          l.flipH = !l.flipH;
          l.x = 2 * axisX - cx - l.width / 2;
        } else {
          l.flipV = !l.flipV;
          l.y = 2 * axisY - cy - l.height / 2;
        }
        l._dirty = true;
        DB.saveLayer(l);
      }
      UI.refreshProperties();
      Renderer.schedule();
      break;
    }
    case 'reset-transform':
      if (layer) {
        pushUndo(snapshotLayer(layer));
        layer.rotation = 0; layer.flipH = false; layer.flipV = false;
        layer.width = layer.naturalWidth; layer.height = layer.naturalHeight;
        layer.x = Math.round((CANVAS_W - layer.width) / 2);
        layer.y = Math.round((CANVAS_H - layer.height) / 2);
        layer._dirty = true;
        DB.saveLayer(layer);
        UI.refreshProperties();
        Renderer.schedule();
      }
      break;
    case 'center-horizontal':
    case 'center-vertical': {
      const ids = State.selectedIds.length ? State.selectedIds : (State.selectedId ? [State.selectedId] : []);
      const targets = ids
        .map(id => State.layers.find(l => l.id === id))
        .filter(l => l && !l.locked);
      if (targets.length === 0) break;
      const left = Math.min(...targets.map(l => l.x));
      const top = Math.min(...targets.map(l => l.y));
      const right = Math.max(...targets.map(l => l.x + l.width));
      const bottom = Math.max(...targets.map(l => l.y + l.height));
      const cx = (left + right) / 2;
      const cy = (top + bottom) / 2;
      const dx = action === 'center-horizontal' ? (CANVAS_W / 2 - cx) : 0;
      const dy = action === 'center-vertical' ? (CANVAS_H / 2 - cy) : 0;
      for (const l of targets) {
        pushUndo(snapshotLayer(l));
        l.x += dx;
        l.y += dy;
        await DB.saveLayer(l);
      }
      UI.refreshProperties();
      Renderer.schedule();
      break;
    }
    case 'align-center-horizontal':
    case 'align-center-vertical': {
      // Align every selected layer's own center to the average of the
      // selected layers' centers (horizontal → one x, vertical → one y).
      // Locked layers are skipped, and a lone layer is a no-op because
      // its center is already the average.
      const targets = selectedLayers(State.layers, State.selectedIds, State.selectedId);
      const axis = action === 'align-center-vertical' ? 'vertical' : 'horizontal';
      const moves = alignedPositions(targets, axis);
      if (moves.length === 0) break;
      // Apply every position before the first await so the whole selection
      // moves as one step (and an immediate read never sees a half-applied
      // alignment); then persist each layer.
      for (const { layer: l, x, y } of moves) {
        pushUndo(snapshotLayer(l));
        l.x = x;
        l.y = y;
      }
      for (const { layer: l } of moves) {
        await DB.saveLayer(l);
      }
      UI.refreshProperties();
      Renderer.schedule();
      break;
    }
    case 'clear-mask': {
      if (!layer) break;
      pushUndoGroup(getPaintGroup(layer));
      for (const l of getPaintGroup(layer)) {
        MaskEngine.clearMask(l);
        DB.saveMask(l);
      }
      Renderer.schedule();
      break;
    }
    case 'fill-mask': {
      if (!layer) break;
      pushUndoGroup(getPaintGroup(layer));
      for (const l of getPaintGroup(layer)) {
        MaskEngine.fillMask(l);
        DB.saveMask(l);
      }
      Renderer.schedule();
      break;
    }
    case 'invert-mask': {
      if (!layer) break;
      pushUndoGroup(getPaintGroup(layer));
      for (const l of getPaintGroup(layer)) {
        MaskEngine.invertMask(l);
        DB.saveMask(l);
      }
      Renderer.schedule();
      break;
    }
    case 'create-image-mask': {
      if (State.selectedIds.length !== 2) break;
      pushUndoState();
      const [idA, idB] = State.selectedIds;
      const idxA = State.layers.findIndex(l => l.id === idA);
      const idxB = State.layers.findIndex(l => l.id === idB);
      if (idxA === -1 || idxB === -1) break;
      // Higher index = visually on top = becomes the mask
      const [baseIdx, maskIdx] = idxA < idxB ? [idxA, idxB] : [idxB, idxA];
      const baseLayer = State.layers[baseIdx];
      const maskLayerObj = State.layers[maskIdx];
      // Set relationship
      if (!baseLayer.imageMaskIds) baseLayer.imageMaskIds = [];
      baseLayer.imageMaskIds.push(maskLayerObj.id);
      maskLayerObj.isMaskFor = baseLayer.id;
      // Place mask layer at end of this base's mask group
      State.layers.splice(maskIdx, 1);
      const newBaseIdx = State.layers.findIndex(l => l.id === baseLayer.id);
      let insertPos = newBaseIdx + 1;
      while (insertPos < State.layers.length && State.layers[insertPos].isMaskFor === baseLayer.id) {
        insertPos++;
      }
      State.layers.splice(insertPos, 0, maskLayerObj);
      // Select the mask layer
      State.selectedId = maskLayerObj.id;
      State.selectedIds = [maskLayerObj.id];
      await DB.saveLayer(baseLayer);
      await DB.saveLayer(maskLayerObj);
      await PageManager.saveActivePage();
      UI.refreshLayerList();
      UI.refreshProperties();
      Renderer.schedule();
      break;
    }
    case 'create-difference-mask': {
      if (State.selectedIds.length !== 2) break;
      pushUndoState();
      const [idA, idB] = State.selectedIds;
      const idxA = State.layers.findIndex(l => l.id === idA);
      const idxB = State.layers.findIndex(l => l.id === idB);
      if (idxA === -1 || idxB === -1) break;
      // Higher index = visually on top = becomes the mask
      const [baseIdx, maskIdx] = idxA < idxB ? [idxA, idxB] : [idxB, idxA];
      const baseLayer = State.layers[baseIdx];
      const maskLayerObj = State.layers[maskIdx];

      // Don't recreate a difference mask if these layers are already paired.
      if (areDifferenceMaskPair(baseLayer, maskLayerObj)) break;

      // Difference-mask model: the original image layer REMAINS as its
      // own layer, and the mask relationship plus a linked COLOR COPY
      // are created — the mask layer (which masks the base) and a
      // visible color copy that shows the mask's color in-session
      // (mask layers themselves are never rendered). The copy is
      // linked to the mask, and the base is linked to the mask, so the
      // linked-layer machinery moves, rotates, scales and reflects all
      // three as one unit until the user unlinks them — the mask and
      // its color stay in the same place and scale over the masked
      // layer.
      if (!baseLayer.imageMaskIds) baseLayer.imageMaskIds = [];
      baseLayer.imageMaskIds.push(maskLayerObj.id);
      maskLayerObj.isMaskFor = baseLayer.id;
      linkLayers(baseLayer, maskLayerObj);

      // Place mask layer at end of this base's mask group
      State.layers.splice(maskIdx, 1);
      const newBaseIdx = State.layers.findIndex(l => l.id === baseLayer.id);
      let insertPos = newBaseIdx + 1;
      while (insertPos < State.layers.length && State.layers[insertPos].isMaskFor === baseLayer.id) {
        insertPos++;
      }
      State.layers.splice(insertPos, 0, maskLayerObj);

      // The color copy: a visible twin of the mask layer, linked to it,
      // inserted right after the mask group so it renders over the base.
      const colorCopy = new Layer({
        ...maskLayerObj.toRecord(),
        id: undefined,
        name: maskLayerObj.name + ' (diff)',
        // The copy is a plain visible layer — no mask relationship of
        // its own, and a fresh link list (toRecord() already clones the
        // source arrays, but these two must start empty regardless).
        imageMaskIds: [],
        isMaskFor: null,
        linkedIds: [],
      });
      // Deep-clone the live canvases so in-session edits on either twin
      // (brushing, reprocessing) never write through to the other.
      for (const canvasKey of ['_originalCanvas', '_processedCanvas', '_maskCanvas']) {
        const src = maskLayerObj[canvasKey];
        if (src) {
          const clone = new OffscreenCanvas(src.width, src.height);
          clone.getContext('2d').drawImage(src, 0, 0);
          colorCopy[canvasKey] = clone;
        }
      }
      colorCopy._dirty = false;
      State.layers.splice(insertPos + 1, 0, colorCopy);
      linkLayers(colorCopy, maskLayerObj);

      await DB.saveLayer(baseLayer);
      await DB.saveLayer(maskLayerObj);
      // Persist the color copy: its record plus the mask layer's stored
      // image and mask blobs (identical pixels, no re-encode needed).
      await DB.saveLayer(colorCopy);
      const copyImgRec = await DB.get('imageBlobs', maskLayerObj.id);
      if (copyImgRec) {
        await DB.put('imageBlobs', { layerId: colorCopy.id, blob: copyImgRec.blob });
      }
      const copyMaskRec = await DB.get('maskBlobs', maskLayerObj.id);
      if (copyMaskRec) {
        await DB.put('maskBlobs', { layerId: colorCopy.id, blob: copyMaskRec.blob });
      } else {
        await DB.saveMask(colorCopy);
      }
      await PageManager.saveActivePage();

      // Select the mask layer so the user can paint it right away
      State.selectedId = maskLayerObj.id;
      State.selectedIds = [maskLayerObj.id];
      UI.refreshLayerList();
      UI.refreshProperties();
      Renderer.schedule();
      break;
    }
    case 'release-image-mask': {
      const maskLayerObj = selectedLayer();
      if (!maskLayerObj?.isMaskFor) break;
      pushUndoState();
      const baseLayer = State.layers.find(l => l.id === maskLayerObj.isMaskFor);
      if (baseLayer) {
        baseLayer.imageMaskIds = (baseLayer.imageMaskIds || []).filter(id => id !== maskLayerObj.id);
      }
      maskLayerObj.isMaskFor = null;
      await DB.saveLayer(maskLayerObj);
      if (baseLayer) await DB.saveLayer(baseLayer);
      await PageManager.saveActivePage();
      State.selectedIds = [maskLayerObj.id];
      UI.refreshLayerList();
      UI.refreshProperties();
      Renderer.schedule();
      break;
    }
    case 'zoom-in':  State.zoom = Math.min(2, State.zoom * 1.25); Renderer.resize(); UI.refreshZoom(); break;
    case 'zoom-out': State.zoom = Math.max(0.04, State.zoom / 1.25); Renderer.resize(); UI.refreshZoom(); break;
    case 'zoom-fit': UI.fitZoom(); break;
    case 'zoom-100': State.zoom = 1; Renderer.resize(); UI.refreshZoom(); break;
    case 'orient-portrait':
      if (State.spreadView) break;
      // Rotating CCW from landscape undoes a prior CW turn, so toggling
      // portrait ↔ landscape preserves the art's appearance.
      if (CANVAS_W > CANVAS_H) {
        rotatePageArt(-90);
        if (State.project) {
          State.project.orientation = 'portrait';
          PageManager.saveActivePage();
        }
      }
      Renderer.resize(); UI.fitZoom(); UI.refreshOrientation(); Renderer.schedule(); break;
    case 'orient-landscape':
      if (State.spreadView) break;
      if (CANVAS_H > CANVAS_W) {
        rotatePageArt(90);
        if (State.project) {
          State.project.orientation = 'landscape';
          PageManager.saveActivePage();
        }
      }
      Renderer.resize(); UI.fitZoom(); UI.refreshOrientation(); Renderer.schedule(); break;
    case 'rotate-page-cw': {
      if (!State.project || State.spreadView) break;
      rotatePageArt(90);
      State.project.orientation = CANVAS_H >= CANVAS_W ? 'portrait' : 'landscape';
      PageManager.saveActivePage();
      Renderer.resize(); UI.fitZoom(); UI.refreshOrientation(); Renderer.schedule();
      break;
    }
    case 'rotate-page-ccw': {
      if (!State.project || State.spreadView) break;
      rotatePageArt(-90);
      State.project.orientation = CANVAS_H >= CANVAS_W ? 'portrait' : 'landscape';
      PageManager.saveActivePage();
      Renderer.resize(); UI.fitZoom(); UI.refreshOrientation(); Renderer.schedule();
      break;
    }
    case 'undo': undo(); break;
    case 'redo': redo(); break;
    case 'new-project':  showProjectDialog(); break;
    case 'open-project': showProjectDialog(); break;
    case 'download-project':
      if (State.project) await ProjectIO.downloadProject(State.project.id);
      break;
    case 'upload-project':
      document.getElementById('project-import-input').click();
      break;
    case 'next-page': {
      const units = computeViewUnits(State.project.pageOrder, State.project.booklet?.binding);
      const idx = units.findIndex(u => u.id === State.unitId);
      const next = units[idx + 1];
      if (next) { await PageManager.loadUnit(next.id); UI.refreshPageList(); }
      break;
    }
    case 'prev-page': {
      const units = computeViewUnits(State.project.pageOrder, State.project.booklet?.binding);
      const idx = units.findIndex(u => u.id === State.unitId);
      const prev = units[idx - 1];
      if (prev) { await PageManager.loadUnit(prev.id); UI.refreshPageList(); }
      break;
    }
    case 'add-folio': await PageManager.addFolio(); break;
    case 'remove-folio': UI.showRemoveFolioDialog?.(); break;
    case 'move-page-up':
    case 'move-page-down': {
      // Touch-friendly page reordering (native drag-and-drop does not fire on
      // touch devices). Moves the current page within the project page order.
      if (!State.project || !State.pageId) break;
      const order = [...State.project.pageOrder];
      const curIdx = order.indexOf(State.pageId);
      if (curIdx === -1) break;
      const swapIdx = action === 'move-page-up' ? curIdx - 1 : curIdx + 1;
      if (swapIdx < 0 || swapIdx >= order.length) break;
      [order[curIdx], order[swapIdx]] = [order[swapIdx], order[curIdx]];
      await PageManager.reorderPages(order);
      State.pages.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      UI.refreshPageList();
      break;
    }
    case 'export': await showExportDialog(); break;
    case 'export-composite': showCompositeExportDialog(); break;
    case 'toggle-margins':
      State.showMargins = !State.showMargins;
      PageManager.saveViewSettings();
      updateViewMenuLabels();
      Renderer.schedule();
      break;
    case 'toggle-grid':
      State.showGrid = !State.showGrid;
      PageManager.saveViewSettings();
      updateViewMenuLabels();
      Renderer.schedule();
      break;
    case 'toggle-center-v':
      State.showVerticalCenter = !State.showVerticalCenter;
      PageManager.saveViewSettings();
      updateViewMenuLabels();
      Renderer.schedule();
      break;
    case 'toggle-center-h':
      State.showHorizontalCenter = !State.showHorizontalCenter;
      PageManager.saveViewSettings();
      updateViewMenuLabels();
      Renderer.schedule();
      break;
    case 'set-margins':
      showMarginsDialog();
      break;
    case 'set-grid':
      showGridDialog();
      break;
    case 'edit-colors':
      showColorManagerDialog();
      break;
  }
}
