/* ═══════════════════════════════════════════════════════════════════
   UI
   ═══════════════════════════════════════════════════════════════════ */

import { State, selectedLayer } from './state.js';
import { RISO_COLORS, CANVAS_W, CANVAS_H } from './constants.js';
import { Renderer } from './renderer.js';
import { DB } from './db.js';
import { pushUndo, snapshotLayer } from './undo.js';
import { computeViewUnits } from './spread-manager.js';
import { FONT_WEIGHTS, italicWeights, snapWeight } from 'type-set';
import { allSelectedAreLinked, areDifferenceMaskPair } from './layer-link-utils.js';
import { isTwoToneShape } from './shape-utils.js';
import { syncTextLayerName } from './layer.js';
import { isTouchDevice } from './touch.js';

const ALL_WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900];
const WEIGHT_NAMES = { 100:'Thin', 200:'ExtraLight', 300:'Light', 400:'Regular', 500:'Medium', 600:'SemiBold', 700:'Bold', 800:'ExtraBold', 900:'Black' };

/**
 * Fill the Variant dropdown with the weights a family really has files for,
 * plus an italic entry for each weight that has one. The tables come from
 * type-set (the same source the renderer loads from), so a family added by
 * scripts/fetch-bundled-google-fonts.mjs shows up here automatically.
 */
export function populateVariantSelect(font, currentWeight, currentStyle) {
  const sel = document.getElementById('prop-text-variant');
  if (!sel) return;
  const weights = FONT_WEIGHTS[font] ?? ALL_WEIGHTS;
  const italics = italicWeights(font);
  const variants = weights.map(w => ({ weight: w, style: 'normal', label: `${w} – ${WEIGHT_NAMES[w]}` }));
  for (const w of italics) {
    variants.push({ weight: w, style: 'italic', label: `${w} – ${WEIGHT_NAMES[w]} Italic` });
  }
  sel.innerHTML = variants.map(v =>
    `<option value="${v.weight}:${v.style}">${v.label}</option>`
  ).join('');

  const style = italics.length ? (currentStyle || 'normal') : 'normal';
  let match = variants.find(v => v.weight === currentWeight && v.style === style);
  if (!match) {
    // The layer asks for a weight/style this family doesn't have: land on
    // the closest upright weight it does have.
    const wanted = snapWeight(font, currentWeight);
    match = variants.find(v => v.weight === wanted && v.style === style)
      || variants.find(v => v.style === 'normal' && v.weight === wanted)
      || variants.filter(v => v.style === 'normal').reduce((a, b) =>
        Math.abs(b.weight - currentWeight) < Math.abs(a.weight - currentWeight) ? b : a
      );
  }
  sel.value = `${match.weight}:${match.style}`;
}

export const KOFI_URL = 'https://ko-fi.com/lnsy47369';

// "Export All Plates" extras: open the Ko-fi page the moment the button is
// clicked, and close the tab once every plate download has been handed to the
// browser. Both are skipped under automation (navigator.webdriver) so e2e runs
// keep their page and stay offline.
export function openKofiTab() {
  if (navigator.webdriver) return;
  // Must run synchronously inside the click gesture or popup blockers eat it.
  window.open(KOFI_URL, '_blank', 'noopener');
}

export function closeWindowAfterExport() {
  if (navigator.webdriver) return;
  // Short delay so the final blob download has started before the tab goes away.
  setTimeout(() => window.close(), 1500);
}

export function appendKofiNotice(parentEl) {
  const existing = parentEl.querySelector('.kofi-notice');
  if (existing) existing.remove();
  const notice = document.createElement('div');
  notice.className = 'kofi-notice';
  notice.style.cssText = 'margin-top:8px;font-size:1.25rem;text-align:center;line-height:1.6;';
  notice.innerHTML = `Enjoying Super Collage? <a href="${KOFI_URL}" target="_blank" rel="noopener" style="color:#000;text-decoration:underline;">Support me on Ko-fi</a>`;
  parentEl.appendChild(notice);
}

export function showKofiToast() {
  const existing = document.querySelector('.kofi-toast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.className = 'kofi-toast';
  toast.style.cssText = 'position:fixed;bottom:44px;left:50%;transform:translateX(-50%);background:#fff;color:#111;border:1px solid rgba(0,0,0,0.38);border-radius:3px;padding:8px 16px;box-shadow:0 2px 6px rgba(0,0,0,0.16);font-size:1.25rem;z-index:9999;text-align:center;white-space:nowrap;';;;
  toast.innerHTML = `Enjoying Super Collage? <a href="${KOFI_URL}" target="_blank" rel="noopener" style="color:#000;text-decoration:underline;">Support me on Ko-fi</a>`;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 6000);
}

export function renderGradientBar(layer) {
  const canvas = document.getElementById('gradient-bar-canvas');
  if (!canvas) return;
  canvas.width = canvas.offsetWidth || 160;
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const stops = layer.gradient.stops;
  const barGrad = ctx.createLinearGradient(0, 0, w, 0);
  stops.forEach(s => barGrad.addColorStop(Math.max(0, Math.min(1, s.position)), s.color));
  ctx.fillStyle = barGrad;
  ctx.fillRect(0, 0, w, h);
  // Draw stop handles
  stops.forEach(s => {
    const x = s.position * w;
    ctx.beginPath();
    ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, h);
    ctx.closePath();
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 1;
    ctx.stroke();
  });
}

export function refreshGradientEditor(layer) {
  const isGradient = layer && layer.colorMode === 'gradient';
  document.getElementById('btn-mode-solid')?.classList.toggle('active', !layer || layer.colorMode === 'solid');
  document.getElementById('btn-mode-gradient')?.classList.toggle('active', isGradient);
  const swatches = document.getElementById('color-swatches');
  const editor = document.getElementById('gradient-editor');
  if (!swatches || !editor) return;
  // The ink palette stays visible in every color mode — gradient/pattern
  // editors show alongside it instead of replacing it.
  swatches.style.display = '';
  if (!isGradient) { editor.classList.add('hidden'); return; }
  editor.classList.remove('hidden');

  const g = layer.gradient;
  document.querySelectorAll('.grad-type-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.gradType === g.type));

  const showAngle = g.type === 'linear' || g.type === 'conic';
  const showCenter = g.type === 'circular' || g.type === 'conic';
  const showMulti = g.type === 'multipolar';
  document.getElementById('grad-angle-row').style.display = showAngle ? '' : 'none';
  document.getElementById('grad-center-row').style.display = (showCenter && !showMulti) ? '' : 'none';

  const angleEl = document.getElementById('grad-angle');
  if (angleEl) { angleEl.value = g.angle || 0; document.getElementById('val-grad-angle').textContent = (g.angle || 0) + '°'; }
  const cxEl = document.getElementById('grad-cx');
  if (cxEl) { cxEl.value = Math.round((g.centerX ?? 0.5) * 100); }
  const cyEl = document.getElementById('grad-cy');
  if (cyEl) { cyEl.value = Math.round((g.centerY ?? 0.5) * 100); }

  // Rebuild stop list
  const list = document.getElementById('gradient-stop-list');
  list.innerHTML = '';
  g.stops.forEach((stop, idx) => {
    const wrapper = document.createElement('div');
    // Header row: color swatch + position label + remove button
    const row = document.createElement('div');
    row.className = 'gradient-stop-row';
    const swatch = document.createElement('div');
    swatch.className = 'stop-swatch';
    swatch.style.background = stop.color;
    const posLabel = document.createElement('span');
    posLabel.style.flex = '1';
    posLabel.textContent = Math.round(stop.position * 100) + '%';
    const removeBtn = document.createElement('button');
    removeBtn.className = 'stop-remove-btn';
    removeBtn.textContent = '✕';
    removeBtn.dataset.stopIdx = idx;
    if (g.stops.length <= 2) removeBtn.disabled = true;
    row.append(swatch, posLabel, removeBtn);
    // Riso color picker row
    const risoRow = document.createElement('div');
    risoRow.className = 'stop-riso-swatches';
    RISO_COLORS.forEach(rc => {
      const sw = document.createElement('div');
      sw.className = 'stop-riso-sw' + (rc.hex === stop.color ? ' selected' : '');
      sw.style.background = rc.hex;
      if (rc.hex === '#FFFFFF') sw.style.borderColor = 'var(--black)';
      sw.title = rc.name;
      sw.dataset.stopIdx = idx;
      sw.dataset.risoColor = rc.hex;
      risoRow.appendChild(sw);
    });
    wrapper.append(row, risoRow);
    list.appendChild(wrapper);
  });

  renderGradientBar(layer);
}

export function refreshPatternEditor(layer) {
  const isPattern = layer && layer.colorMode === 'pattern';
  document.getElementById('btn-mode-pattern')?.classList.toggle('active', isPattern);
  const editor = document.getElementById('pattern-editor');
  if (!editor) return;
  if (!isPattern) { editor.classList.add('hidden'); return; }
  editor.classList.remove('hidden');

  const p = layer.pattern;
  document.querySelectorAll('.pat-type-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.patType === p.type));

  const buildSwatches = (containerId, selectedColor, colorKey) => {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = '';
    RISO_COLORS.forEach(rc => {
      const sw = document.createElement('div');
      sw.className = 'pat-color-sw' + (rc.hex === selectedColor ? ' selected' : '');
      sw.style.background = rc.hex;
      if (rc.hex === '#FFFFFF') sw.style.borderColor = 'var(--black)';
      sw.title = rc.name;
      sw.dataset.patColor = rc.hex;
      sw.dataset.patColorKey = colorKey;
      container.appendChild(sw);
    });
  };
  buildSwatches('pat-color1-swatches', p.color1, 'color1');
  buildSwatches('pat-color2-swatches', p.color2, 'color2');

  const sizeEl = document.getElementById('pat-size');
  if (sizeEl) { sizeEl.value = p.size || 20; document.getElementById('val-pat-size').textContent = p.size || 20; }
  const angleEl = document.getElementById('pat-angle');
  if (angleEl) { angleEl.value = p.angle || 0; document.getElementById('val-pat-angle').textContent = (p.angle || 0) + '°'; }
}

let _lockDrag = null;

function layerRowForId(id) {
  return document.querySelector(`#layer-list .layer-row[data-layer-id="${id}"]`);
}

function syncLockRowDom(layer) {
  const row = layerRowForId(layer.id);
  if (!row) return;
  row.classList.toggle('locked-row', !!layer.locked);
  row.draggable = !layer.locked;
  const lock = row.querySelector('.layer-lock');
  if (lock) {
    lock.classList.toggle('locked', !!layer.locked);
    lock.textContent = layer.locked ? '🔒' : '🔓';
    lock.title = layer.locked ? 'Unlock layer' : 'Lock layer';
  }
}

function applyLockState(layer, locked, { fromDrag = false } = {}) {
  if (!layer || layer.locked === locked) return false;
  pushUndo(snapshotLayer(layer));
  layer.locked = locked;
  if (layer.locked && State.selectedIds.includes(layer.id)) {
    State.selectedIds = State.selectedIds.filter(id => id !== layer.id);
    State.selectedId = State.selectedIds[State.selectedIds.length - 1] || null;
    UI.refreshProperties();
    Renderer.drawOverlay();
    // Selection highlight changes; update row classes without a full rebuild.
    document.querySelectorAll('#layer-list .layer-row').forEach(r => {
      r.classList.toggle('selected', State.selectedIds.includes(r.dataset.layerId));
    });
  }
  DB.saveLayer(layer);
  if (fromDrag) {
    syncLockRowDom(layer);
  } else {
    UI.refreshLayerList();
  }
  return true;
}

function lockFromPoint(clientX, clientY) {
  const el = document.elementFromPoint(clientX, clientY);
  if (!el) return null;
  const lock = el.closest ? el.closest('.layer-lock') : null;
  if (!lock) return null;
  const row = lock.closest('.layer-row');
  if (!row) return null;
  return { lock, layerId: row.dataset.layerId };
}

function endLockDrag(e) {
  if (!_lockDrag) return;
  if (e && _lockDrag.pointerId !== undefined && e.pointerId !== _lockDrag.pointerId) return;
  const drag = _lockDrag;
  _lockDrag = null;
  if (drag.captureTarget) {
    try { drag.captureTarget.releasePointerCapture(drag.pointerId); } catch (_e) {}
  }
  window.removeEventListener('pointermove', onLockDragMove, true);
  window.removeEventListener('pointerup', onLockDragEnd, true);
  window.removeEventListener('pointercancel', onLockDragEnd, true);
}

function onLockDragMove(e) {
  if (!_lockDrag || e.pointerId !== _lockDrag.pointerId) return;
  const hit = lockFromPoint(e.clientX, e.clientY);
  if (!hit || _lockDrag.visited.has(hit.layerId)) return;
  const layer = State.layers.find(l => l.id === hit.layerId);
  if (!layer) return;
  _lockDrag.visited.add(hit.layerId);
  _lockDrag.moved = true;
  applyLockState(layer, _lockDrag.lockTo, { fromDrag: true });
}

function onLockDragEnd(e) {
  if (!_lockDrag || e.pointerId !== _lockDrag.pointerId) return;
  UI._suppressLockClickUntil = Date.now() + 400;
  endLockDrag(e);
}

export const UI = {
  _suppressLockClickUntil: 0,
  // Set once at module load: touch devices get the layer multi-select
  // checkbox (shift-click multi-select is unavailable on a tablet).
  touchUI: isTouchDevice(),

  /**
   * True while the touch multi-select checkbox is checked, which makes
   * layer taps behave like shift-clicks (toggle in/out of the selection).
   */
  isLayerMultiSelectActive() {
    const box = document.getElementById('layer-multiselect-checkbox');
    return Boolean(box && box.checked);
  },

  refreshColorSwatches() {
    const container = document.getElementById('color-swatches');
    if (!container) return;
    container.innerHTML = '';
    const l = selectedLayer();
    // Shape layers are single-ink (one part per layer): highlight the active
    // part's ink so the swatch selection matches what the layer prints with.
    const isShape = !!(l && l.isShape && !l.isColorSeparation);
    let selectedHex;
    if (isShape) {
      selectedHex = l.shapeHasFill
        ? (l.shapeFillColor || l.color || null)
        : (l.shapeStrokeColor || null);
    } else {
      selectedHex = l?.color || null;
    }
    for (const rc of RISO_COLORS) {
      if (rc.hex === '#FFFFFF') continue;
      // Mixed inks carry the recipe that produced them; mark them so the
      // double-click-to-edit affordance is discoverable.
      const mixed = !!(rc.inks && Object.keys(rc.inks).length > 0);
      const sw = document.createElement('div');
      sw.className = 'color-swatch' + (rc.hex === selectedHex ? ' selected' : '') + (mixed ? ' mixed-ink' : '');
      sw.dataset.color = rc.hex;
      if (mixed) sw.dataset.mixed = '1';
      sw.style.background = rc.hex;
      sw.title = rc.name;
      container.appendChild(sw);
    }
    // "+ ink" affordance at the end of the palette: opens the ink mixing
    // view so the user can mix inks without leaving the right panel.
    const addBtn = document.createElement('button');
    addBtn.className = 'color-swatch-add';
    addBtn.type = 'button';
    addBtn.title = 'Mix ink…';
    addBtn.textContent = '+';
    container.appendChild(addBtn);
  },

  refreshLayerList() {
    const list = document.getElementById('layer-list');
    list.innerHTML = '';
    if (!State.layers.length) {
      list.innerHTML = '<div style="padding:8px;font-size:1.15rem;color:var(--dark-gray);text-align:center;">No layers</div>';
      return;
    }
    for (let i = State.layers.length - 1; i >= 0; i--) {
      const l = State.layers[i];
      syncTextLayerName(l);
      let rowClass = 'layer-row';
      if (State.selectedIds.includes(l.id)) rowClass += ' selected';
      if (l.isMaskFor)          rowClass += ' layer-row--mask';
      if (l.imageMaskIds?.length) rowClass += ' layer-row--masked';
      if (l.linkedIds?.length)    rowClass += ' layer-row--linked';
      if (l.locked)      rowClass += ' locked-row';
      const row = document.createElement('div');
      row.className = rowClass;
      row.draggable = !l.locked;
      row.dataset.layerId = l.id;

      const vis = document.createElement('span');
      vis.className = 'layer-vis';
      vis.textContent = l.visible ? '◉' : '○';
      vis.addEventListener('click', e => {
        e.stopPropagation();
        pushUndo(snapshotLayer(l));
        l.visible = !l.visible;
        DB.saveLayer(l);
        this.refreshLayerList();
        Renderer.schedule();
      });

      const dot = document.createElement('div');
      dot.className = 'layer-color-dot';
      if (l.isColorSeparation) {
        const stopsStr = l.separationColors.map((c, i) => `${c} ${Math.round(i / (l.separationColors.length - 1) * 100)}%`).join(', ');
        dot.style.background = `linear-gradient(to right, ${stopsStr})`;
      } else if (l.colorMode === 'gradient' && l.gradient?.stops?.length >= 2) {
        const stopsStr = l.gradient.stops.map(s => `${s.color} ${Math.round(s.position * 100)}%`).join(', ');
        dot.style.background = `linear-gradient(to right, ${stopsStr})`;
      } else if (l.colorMode === 'pattern' && l.pattern) {
        const p = l.pattern;
        if (p.type === 'stripes') {
          dot.style.background = `repeating-linear-gradient(${(p.angle || 0) + 90}deg, ${p.color1}, ${p.color1} ${p.size/2}px, ${p.color2} ${p.size/2}px, ${p.color2} ${p.size}px)`;
        } else {
          dot.style.background = p.color1;
        }
      } else {
        dot.style.background = l.color;
      }

      const name = document.createElement('div');
      name.className = 'layer-name';
      const prefix = l.isText ? 'T ' : l.isMaskFor ? '⬦ ' : l.linkedIds?.length ? '⧉ ' : '';
      name.textContent = prefix + l.name;
      name.addEventListener('dblclick', e => {
        e.stopPropagation();
        const n = prompt('Layer name:', l.name);
        if (n?.trim()) { pushUndo(snapshotLayer(l)); l.name = n.trim(); DB.saveLayer(l); this.refreshLayerList(); }
      });

      const lock = document.createElement('span');
      lock.className = 'layer-lock' + (l.locked ? ' locked' : '');
      lock.textContent = l.locked ? '🔒' : '🔓';
      lock.title = l.locked ? 'Unlock layer' : 'Lock layer';
      lock.draggable = false;
      lock.addEventListener('pointerdown', e => {
        e.stopPropagation();
        e.preventDefault();
        if (e.button !== 0) return;
        const lockTo = !l.locked;
        _lockDrag = {
          pointerId: e.pointerId,
          lockTo,
          visited: new Set([l.id]),
          moved: false,
          captureTarget: lock,
        };
        try { lock.setPointerCapture(e.pointerId); } catch (_e) {}
        window.addEventListener('pointermove', onLockDragMove, true);
        window.addEventListener('pointerup', onLockDragEnd, true);
        window.addEventListener('pointercancel', onLockDragEnd, true);
        applyLockState(l, lockTo, { fromDrag: true });
      });
      lock.addEventListener('click', e => {
        e.stopPropagation();
        // Pointer gesture already handled toggle/drag; suppress duplicate click.
        if (Date.now() < UI._suppressLockClickUntil) return;
        applyLockState(l, !l.locked);
      });

      row.append(vis, lock, dot, name);
      row.addEventListener('click', e => {
        if (UI._suppressLayerClick) return;
        if (l.locked) return;
        if (e.shiftKey || UI.isLayerMultiSelectActive()) {
          const idx = State.selectedIds.indexOf(l.id);
          if (idx === -1) {
            State.selectedIds.push(l.id);
            State.selectedId = l.id;
          } else {
            State.selectedIds.splice(idx, 1);
            State.selectedId = State.selectedIds[State.selectedIds.length - 1] || null;
          }
        } else {
          State.selectedId = l.id;
          State.selectedIds = [l.id];
        }
        this.refreshLayerList();
        this.refreshProperties();
        Renderer.drawOverlay();
      });
      list.appendChild(row);
    }

    const splitBtn = document.getElementById('btn-split-color-separation');
    if (splitBtn) {
      const sel = selectedLayer();
      splitBtn.style.display = (sel && (sel.isColorSeparation || isTwoToneShape(sel) || sel.importedGroupId)) ? '' : 'none';
    }

    const linkBtn = document.getElementById('btn-link-layers');
    if (linkBtn) {
      const canLink = State.selectedIds.length > 1;
      linkBtn.style.display = canLink ? '' : 'none';
      linkBtn.textContent = (canLink && allSelectedAreLinked(State.selectedIds)) ? 'Unlink' : 'Link';
    }

    const mergeBtn = document.getElementById('btn-merge-layers');
    if (mergeBtn) {
      mergeBtn.style.display = State.selectedIds.length > 1 ? '' : 'none';
    }
  },

  refreshPageList() {
    const list = document.getElementById('page-list');
    if (!list) return;
    list.innerHTML = '';
    const pages = State.pages || [];

    if (!pages.length) {
      list.innerHTML = '<div style="padding:8px;font-size:1.15rem;color:var(--dark-gray);text-align:center;">No pages</div>';
      return;
    }

    const units = computeViewUnits(State.project.pageOrder, State.project.booklet?.binding);
    const pageById = new Map(pages.map(p => [p.id, p]));

    for (const unit of units) {
      const row = document.createElement('div');
      row.className = 'page-row' + (unit.id === State.unitId ? ' selected' : '');
      row.dataset.unitId = unit.id;
      row.draggable = true;

      const thumb = document.createElement('div');
      thumb.className = 'page-thumb';

      const name = document.createElement('div');
      name.className = 'page-name';

      if (unit.type === 'spread') {
        const leftPage = pageById.get(unit.leftPageId);
        const rightPage = pageById.get(unit.rightPageId);
        const aspect = (leftPage?.width || 1) / (leftPage?.height || 1);
        thumb.style.width = Math.min(24, Math.round(24 * aspect * 2)) + 'px';
        thumb.style.height = Math.min(24, Math.round(18 / aspect)) + 'px';
        name.textContent = `${leftPage?.name || ''} + ${rightPage?.name || ''}`;
        name.addEventListener('dblclick', e => {
          e.stopPropagation();
          const target = leftPage;
          const n = prompt('Page name:', target?.name || '');
          if (n?.trim() && target) {
            window.PageManager.renamePage(target.id, n.trim()).then(() => {
              target.name = n.trim();
              this.refreshPageList();
            });
          }
        });
      } else {
        const page = pageById.get(unit.pageId);
        const aspect = (page?.width || 1) / (page?.height || 1);
        thumb.style.width = Math.min(18, Math.round(24 * aspect)) + 'px';
        thumb.style.height = Math.min(24, Math.round(18 / aspect)) + 'px';
        name.textContent = page?.name || '';
        name.addEventListener('dblclick', e => {
          e.stopPropagation();
          const target = page;
          const n = prompt('Page name:', target?.name || '');
          if (n?.trim() && target) {
            window.PageManager.renamePage(target.id, n.trim()).then(() => {
              target.name = n.trim();
              this.refreshPageList();
            });
          }
        });
      }

      const meta = document.createElement('div');
      meta.className = 'page-spread-meta';
      meta.style.cssText = 'margin-left:auto;font-size:1rem;color:var(--dark-gray);';
      meta.textContent = unit.type === 'spread' ? 'S' : '';

      row.append(thumb, name, meta);
      row.addEventListener('click', () => {
        window.PageManager.loadUnit(unit.id).then(() => this.refreshPageList());
      });
      list.appendChild(row);
    }

    const isBooklet = State.project?.booklet?.binding === 'saddle-stitch';
    const addFolioBtn = document.querySelector('[data-action="add-folio"]');
    const removeFolioBtn = document.querySelector('[data-action="remove-folio"]');
    if (addFolioBtn) addFolioBtn.style.display = isBooklet ? '' : 'none';
    if (removeFolioBtn) {
      removeFolioBtn.style.display = isBooklet ? '' : 'none';
      // A folio is four pages: it can only go when the project would keep
      // at least one page behind.
      removeFolioBtn.disabled = !isBooklet || (State.project?.pageOrder?.length || 0) <= 4;
      removeFolioBtn.title = removeFolioBtn.disabled
        ? 'A folio needs 4 pages, and one page must remain'
        : 'Remove folio (4 pages)';
    }
  },

  _folioThumbUrls: [],
  _selectedFolioPageIds: null,

  async showRemoveFolioDialog() {
    const dialog = document.getElementById('remove-folio-dialog');
    if (!dialog) return;
    this._selectedFolioPageIds = null;
    document.getElementById('btn-confirm-remove-folio').disabled = true;
    await this._refreshFolioChooser();
    dialog.classList.remove('hidden');
  },

  hideRemoveFolioDialog() {
    const dialog = document.getElementById('remove-folio-dialog');
    if (dialog) dialog.classList.add('hidden');
    for (const url of this._folioThumbUrls) URL.revokeObjectURL(url);
    this._folioThumbUrls = [];
    this._selectedFolioPageIds = null;
  },

  async _refreshFolioChooser() {
    const list = document.getElementById('folio-list');
    if (!list) return;
    list.innerHTML = '';
    for (const url of this._folioThumbUrls) URL.revokeObjectURL(url);
    this._folioThumbUrls = [];

    const order = State.project?.pageOrder || [];
    if (order.length < 4) {
      list.innerHTML = '<div style="padding:8px;font-size:1.15rem;color:var(--dark-gray);text-align:center;">Not enough pages to remove a folio.</div>';
      return;
    }

    const pageById = new Map(State.pages.map(p => [p.id, p]));
    const groups = [];
    for (let i = 0; i < order.length; i += 4) {
      groups.push(order.slice(i, i + 4));
    }

    for (let gi = 0; gi < groups.length; gi++) {
      const group = groups[gi];
      const row = document.createElement('div');
      row.className = 'folio-row';
      row.dataset.pageIds = group.join(',');

      const label = document.createElement('div');
      label.className = 'folio-label';
      label.textContent = `Folio ${gi + 1}`;
      row.appendChild(label);

      const thumbs = document.createElement('div');
      thumbs.className = 'folio-thumbs';

      for (const pageId of group) {
        const page = pageById.get(pageId);
        const thumb = document.createElement('img');
        thumb.className = 'folio-thumb';
        thumb.alt = page?.name || pageId;
        thumb.src = await window.PageManager.renderPageThumbnail(pageId, 48, 64);
        this._folioThumbUrls.push(thumb.src);
        thumbs.appendChild(thumb);
      }

      const names = document.createElement('div');
      names.className = 'folio-names';
      names.textContent = group.map(id => pageById.get(id)?.name || id).join(', ');

      row.appendChild(thumbs);
      row.appendChild(names);
      row.addEventListener('click', () => {
        list.querySelectorAll('.folio-row').forEach(r => r.classList.remove('selected'));
        row.classList.add('selected');
        this._selectedFolioPageIds = group;
        document.getElementById('btn-confirm-remove-folio').disabled = false;
      });
      list.appendChild(row);
    }
  },

  confirmRemoveFolio() {
    return this._selectedFolioPageIds;
  },

  refreshProperties() {
    const layer = selectedLayer();
    const noSelMsg = document.getElementById('no-selection-msg');
    const layerProps = document.getElementById('layer-props');
    // The palette view (Riso Color section) is always visible: with no
    // layer selected only that section shows, so inks stay reachable while
    // nothing is selected.
    const paletteSection = document.querySelector('#layer-props .prop-section:has(#color-swatches)');
    layerProps.style.display = '';
    if (!layer) {
      noSelMsg.style.display = '';
      for (const sec of layerProps.querySelectorAll('.prop-section')) {
        sec.style.display = (sec === paletteSection) ? '' : 'none';
      }
    } else {
      noSelMsg.style.display = 'none';
      // Restore all sections first — the per-layer conditions below then
      // hide whatever does not apply to the selected layer.
      for (const sec of layerProps.querySelectorAll('.prop-section')) {
        sec.style.display = '';
      }
    }
    this.refreshColorSwatches();
    if (!layer) { document.getElementById('status-layer').textContent = '—'; return; }

    syncTextLayerName(layer);

    document.getElementById('prop-x').value   = Math.round(layer.x);
    document.getElementById('prop-y').value   = Math.round(layer.y);
    document.getElementById('prop-w').value   = Math.round(layer.width);
    document.getElementById('prop-h').value   = Math.round(layer.height);
    document.getElementById('prop-rot').value = Math.round(layer.rotation);

    // Show/hide text vs image controls
    const textProps = document.getElementById('text-props');
    const imageSection = document.querySelector('#layer-props .prop-section:has(#prop-brightness)');
    const halftoneSection = document.querySelector('#layer-props .prop-section:has(.halftone-opts)');
    if (textProps) textProps.style.display = layer.isText ? '' : 'none';
    if (imageSection) imageSection.style.display = layer.isText ? 'none' : '';
    if (halftoneSection) halftoneSection.style.display = layer.isText ? 'none' : '';

    if (layer.isText) {
      document.getElementById('prop-text').value = layer.text;
      document.getElementById('prop-text-font').value = layer.textFontFamily;
      document.getElementById('prop-text-size').value = layer.textFontSize;
      document.getElementById('prop-text-size-range').value = layer.textFontSize;
      populateVariantSelect(layer.textFontFamily, layer.textFontWeight, layer.textFontStyle);
      document.getElementById('prop-text-spacing').value = layer.textLetterSpacing;
      document.getElementById('prop-text-leading').value = layer.textLineHeight;
      document.getElementById('prop-text-align').value = layer.textAlign;
    }

    const setRange = (id, valId, val) => {
      document.getElementById(id).value = val;
      document.getElementById(valId).textContent = val;
    };
    setRange('prop-brightness', 'val-brightness', layer.brightness);
    setRange('prop-contrast',   'val-contrast',   layer.contrast);
    document.getElementById('btn-invert-image').classList.toggle('active', layer.invert);
    setRange('prop-halftone-size', 'val-halftone-size', layer.halftoneSize);
    setRange('prop-halftone-angle', 'val-halftone-angle', layer.halftoneAngle);

    const isGrayscale = layer.halftoneType === 'grayscale' || layer.halftoneType === 'screen';
    document.getElementById('halftone-size-row').classList.toggle('hidden', layer.halftoneType === 'grayscale');
    document.getElementById('halftone-angle-row')?.classList.toggle('hidden', isGrayscale);

    // Spectrolite separation methods — contextual rows
    const sepType = layer.halftoneType;
    const setRow = (id, show) => { const el = document.getElementById(id); if (el) el.classList.toggle('hidden', !show); };
    setRow('screen-shape-row', sepType === 'screen');
    setRow('dither-method-row', sepType === 'errordiff');
    setRow('sep-style-row', !!layer.isColorSeparation);
    setRow('ink-opacity-row', !!layer.isColorSeparation && sepType !== 'none');
    const sepStyleSel = document.getElementById('prop-sep-style');
    if (sepStyleSel) sepStyleSel.value = layer.separationStyle || 'lut';
    const shapeSel = document.getElementById('prop-halftone-shape');
    if (shapeSel) shapeSel.value = layer.halftoneShape || 'circle';
    const ditherSel = document.getElementById('prop-dither-method');
    if (ditherSel) ditherSel.value = layer.ditherMethod || 'atkinson';
    const ops = (Array.isArray(layer.inkOpacities) && layer.inkOpacities.length)
      ? layer.inkOpacities.filter(v => v != null) : null;
    const opacityPct = ops && ops.length
      ? Math.round((ops.reduce((x, y) => x + y, 0) / ops.length) * 100) : 100;
    setRange('prop-ink-opacity', 'val-ink-opacity', opacityPct);
    document.getElementById('val-ink-opacity').textContent = opacityPct + '%';

    document.querySelectorAll('.halftone-opt').forEach(b =>
      b.classList.toggle('active', b.dataset.halftone === layer.halftoneType));

    refreshGradientEditor(layer);
    refreshPatternEditor(layer);
    document.getElementById('status-layer').textContent = layer.name;

    // Shape Attributes panel
    if (layer && layer.isShape) this.refreshShapeProperties(layer);
    const shapeSection = document.getElementById('shape-attributes');
    if (shapeSection) shapeSection.style.display = (layer && layer.isShape) ? '' : 'none';

    // Image mask buttons
    const createMaskBtn = document.getElementById('btn-create-image-mask');
    const createDiffMaskBtn = document.getElementById('btn-create-difference-mask');
    const releaseMaskBtn = document.getElementById('btn-release-image-mask');
    const imageMaskRow = document.getElementById('image-mask-row');
    const [selA, selB] = State.selectedIds.map(id => State.layers.find(x => x.id === id));
    const alreadyLinked = selA && selB && (
      (selA.imageMaskIds || []).includes(selB.id) ||
      (selB.imageMaskIds || []).includes(selA.id)
    );
    const canCreate = State.selectedIds.length === 2 &&
      selA && selB &&
      !selA.isMaskFor && !selB.isMaskFor &&
      !alreadyLinked &&
      !areDifferenceMaskPair(selA, selB);
    createMaskBtn.style.display = canCreate ? '' : 'none';
    createDiffMaskBtn.style.display = canCreate ? '' : 'none';
    releaseMaskBtn.style.display = layer.isMaskFor ? '' : 'none';
    imageMaskRow.style.display = (canCreate || layer.isMaskFor) ? '' : 'none';
  },

  refreshShapeProperties(layer) {
    const section = document.getElementById('shape-attributes');
    if (section) section.style.display = (layer && layer.isShape) ? '' : 'none';
    if (!layer || !layer.isShape) return;

    const fillCheck = document.getElementById('prop-shape-fill');
    const borderCheck = document.getElementById('prop-shape-border');
    const widthRange = document.getElementById('prop-shape-stroke-width');
    const widthNum = document.getElementById('prop-shape-stroke-width-num');
    const widthRow = document.getElementById('shape-stroke-width-row');

    if (fillCheck) fillCheck.checked = !!layer.shapeHasFill;
    if (borderCheck) borderCheck.checked = !!layer.shapeHasStroke;
    if (widthRange) widthRange.value = layer.shapeStrokeWidth;
    if (widthNum) widthNum.value = layer.shapeStrokeWidth;
    if (widthRow) widthRow.style.display = layer.shapeHasStroke ? '' : 'none';
  },

  refreshZoom() {
    const pct = Math.round(State.zoom * 100) + '%';
    document.getElementById('zoom-display').textContent = pct;
    document.getElementById('status-zoom').textContent = pct;
  },

  updateBrushCursorSize() {
    // Brush size is in screen pixels; cursor is the same size regardless of zoom.
    const px = State.brushSize;
    const cursor = document.getElementById('brush-cursor');
    if (cursor) {
      cursor.style.width = px + 'px';
      cursor.style.height = px + 'px';
    }
  },

  updateBrushPopout() {
    const label = document.getElementById('brush-popout-label');
    const input = document.getElementById('brush-popout-input');
    const range = document.getElementById('brush-popout-range');
    const preview = document.getElementById('brush-popout-preview');
    const scaleEl = document.getElementById('brush-popout-scale');
    if (label) label.textContent = State.brushSize;
    if (input) input.value = State.brushSize;
    if (range) range.value = State.brushSize;
    if (preview) {
      const wrap = document.getElementById('brush-popout-preview-wrap');
      const maxD = wrap ? Math.min(wrap.clientWidth, wrap.clientHeight) - 8 : 296;
      const trueSize = State.brushSize;
      if (trueSize <= maxD) {
        preview.style.width = trueSize + 'px';
        preview.style.height = trueSize + 'px';
        preview.style.transform = 'none';
        if (scaleEl) scaleEl.textContent = '';
      } else {
        preview.style.width = maxD + 'px';
        preview.style.height = maxD + 'px';
        preview.style.transform = 'none';
        if (scaleEl) scaleEl.textContent = `1:${Math.ceil(trueSize / maxD)}`;
      }
    }
  },

  setTool(tool) {
    State.tool = tool;
    document.querySelectorAll('.tool-btn[data-tool]').forEach(b =>
      b.classList.toggle('active', b.dataset.tool === tool));
    document.body.className = 'tool-' + tool;
    const names = {
      select: 'Select',
      'mask-draw': 'Mask Draw', 'mask-erase': 'Mask Erase',
      'paint-bucket': 'Color Layer — Fill Bucket',
      eyedropper: 'Eyedropper — Pick Ink',
      'text-line': 'Type — Click or Drag',
      'shape-rect': 'Rectangle', 'shape-ellipse': 'Ellipse', 'shape-poly': 'Polygon',
      zoom: 'Zoom',
    };
    document.getElementById('status-tool').textContent = names[tool] || tool;
    const isShape = tool.startsWith('shape-');
    document.getElementById('shape-options').style.display = isShape ? '' : 'none';
    document.getElementById('poly-options').style.display = (tool === 'shape-poly') ? '' : 'none';
    const bucketOptions = document.getElementById('bucket-options');
    if (bucketOptions) bucketOptions.style.display = tool === 'paint-bucket' ? '' : 'none';
    const isMask = tool === 'mask-draw' || tool === 'mask-erase';
    if (!isMask) document.getElementById('brush-cursor').style.display = 'none';
  },

  fitZoom() {
    const scroll = document.getElementById('canvas-scroll');
    const z = Math.min((scroll.clientWidth - 24) / CANVAS_W, (scroll.clientHeight - 24) / CANVAS_H);
    State.zoom = Math.max(0.04, Math.min(2, z));
    Renderer.resize();
    this.refreshZoom();
  },

  refreshOrientation() {
    const isPortrait = CANVAS_H >= CANVAS_W;
    document.getElementById('btn-portrait').classList.toggle('active', isPortrait);
    document.getElementById('btn-landscape').classList.toggle('active', !isPortrait);
  },
};
