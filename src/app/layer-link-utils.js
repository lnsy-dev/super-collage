/* ═══════════════════════════════════════════════════════════════════
   Layer Link helpers
   Links between layers are stored as a symmetric `linkedIds` array on
   each Layer. These helpers make it easy to query and mutate links.
   ═══════════════════════════════════════════════════════════════════ */

import { State } from './state.js';

export function isLinkedTo(a, b) {
  if (!a || !b || a.id === b.id) return false;
  return (a.linkedIds || []).includes(b.id) && (b.linkedIds || []).includes(a.id);
}

export function linkLayers(a, b) {
  if (!a || !b || a.id === b.id) return;
  if (!a.linkedIds) a.linkedIds = [];
  if (!b.linkedIds) b.linkedIds = [];
  if (!a.linkedIds.includes(b.id)) a.linkedIds.push(b.id);
  if (!b.linkedIds.includes(a.id)) b.linkedIds.push(a.id);
}

export function unlinkLayers(a, b) {
  if (!a || !b) return;
  a.linkedIds = (a.linkedIds || []).filter(id => id !== b.id);
  b.linkedIds = (b.linkedIds || []).filter(id => id !== a.id);
}

export function getLinkedLayers(layer) {
  if (!layer || !layer.linkedIds?.length) return [];
  return layer.linkedIds
    .map(id => State.layers.find(l => l.id === id))
    .filter(l => l && l.id !== layer.id && !l.locked);
}

export function getLinkGroup(layer) {
  if (!layer) return [];
  const group = [layer];
  for (const l of getLinkedLayers(layer)) {
    if (!group.includes(l)) group.push(l);
  }
  return group;
}

/**
 * Transitive link group: every layer reachable from `layer` through the
 * symmetric `linkedIds` graph, following chains (A–B–C means scaling A
 * must reach C). Includes locked layers as bridge nodes so traversal
 * doesn't stop at them; callers decide whether to skip locked members
 * when applying a transform.
 */
export function getLinkClosure(layer) {
  if (!layer) return [];
  const seen = new Set([layer.id]);
  const out = [];
  const queue = [layer];
  while (queue.length) {
    const cur = queue.shift();
    for (const id of cur.linkedIds || []) {
      if (seen.has(id)) continue;
      const l = State.layers.find(x => x.id === id);
      if (!l) continue;
      seen.add(id);
      out.push(l);
      queue.push(l);
    }
  }
  return out;
}

/**
 * Image-mask layers belonging to any layer in `roots`: every layer M whose
 * `isMaskFor` points at a root, or that a root lists in `imageMaskIds`.
 * The roots themselves are not included.
 */
export function getMaskGroupLayers(roots) {
  const list = (roots || []).filter(Boolean);
  const rootIds = new Set(list.map(l => l.id));
  const group = [];
  for (const l of State.layers) {
    if (!l || rootIds.has(l.id) || !l.isMaskFor) continue;
    if (rootIds.has(l.isMaskFor) || list.some(r => (r.imageMaskIds || []).includes(l.id))) {
      group.push(l);
    }
  }
  return group;
}

/**
 * Everything that must SCALE together with `primary`:
 *   - the transitive link closure (chains A–B–C included, locked members
 *     traversed through but excluded from the result),
 *   - the image-mask layers of any group member, and
 *   - the layers linked to those mask layers (difference-mask diff copies,
 *     which must stay aligned with their mask).
 * Excludes `primary` itself; dedupes. Order is stable.
 */
export function getScaleGroup(primary) {
  if (!primary) return [];
  const seen = new Set([primary.id]);
  const closureOf = start => {
    const res = [];
    const queue = [start];
    while (queue.length) {
      const cur = queue.shift();
      for (const id of cur.linkedIds || []) {
        if (seen.has(id)) continue;
        const l = State.layers.find(x => x.id === id);
        if (!l) continue;
        seen.add(id);
        res.push(l);
        queue.push(l);
      }
    }
    return res;
  };
  const out = [];
  const add = l => { if (l && !l.locked && !out.includes(l)) out.push(l); };
  const linked = closureOf(primary);
  linked.forEach(add);
  for (const m of getMaskGroupLayers([primary, ...linked])) {
    add(m);
    closureOf(m).forEach(add);
  }
  return out;
}

export function allSelectedAreLinked(selectedIds) {
  if (!selectedIds || selectedIds.length < 2) return false;
  const layers = selectedIds
    .map(id => State.layers.find(l => l.id === id))
    .filter(Boolean);
  if (layers.length !== selectedIds.length) return false;
  for (let i = 0; i < layers.length; i++) {
    for (let j = i + 1; j < layers.length; j++) {
      if (!isLinkedTo(layers[i], layers[j])) return false;
    }
  }
  return true;
}

export function unlinkLayerFromAll(layer) {
  if (!layer || !layer.linkedIds?.length) return;
  for (const linked of getLinkedLayers(layer)) {
    linked.linkedIds = (linked.linkedIds || []).filter(id => id !== layer.id);
  }
  layer.linkedIds = [];
}

/**
 * Difference-mask deletion cascade: deleting the mask layer of a
 * difference mask (or any of its linked color copies) must remove the
 * whole mask + color overlay — otherwise the surviving color copy keeps
 * showing the deleted mask's color as a ghost layer, and a surviving
 * mask keeps cutting the base invisibly. Only mask↔color links cascade:
 *   - a mask layer cascades to its directly linked plain layers (its
 *     color copies), never to the base it masks (that base may have
 *     other masks and must stay);
 *   - a plain layer cascades to a linked mask only when that mask does
 *     NOT mask it (i.e. it is a color copy, not the masked base);
 *   - plain layer↔layer user links never delete their partners.
 * Returns every id to delete, requested ids included.
 */
export function differenceMaskDeletionIds(layerIds) {
  const expanded = new Set(layerIds || []);
  let grew = true;
  while (grew) {
    grew = false;
    for (const l of State.layers) {
      if (!expanded.has(l.id)) continue;
      for (const linkedId of (l.linkedIds || [])) {
        if (expanded.has(linkedId)) continue;
        const linked = State.layers.find(x => x.id === linkedId);
        if (!linked) continue;
        if (l.isMaskFor) {
          // Mask layer → its linked color copies (plain layers that are
          // neither the base it masks nor bases of their own masks).
          if (!linked.isMaskFor && linked.id !== l.isMaskFor && !(linked.imageMaskIds || []).length) {
            expanded.add(linkedId);
            grew = true;
          }
        } else if (!(l.imageMaskIds || []).length) {
          // Plain layer → a linked mask that masks some OTHER layer: a
          // color copy of that mask. If the mask masks THIS layer, this
          // layer is the masked base and the mask must stay.
          if (linked.isMaskFor && linked.isMaskFor !== l.id) {
            expanded.add(linkedId);
            grew = true;
          }
        }
      }
    }
  }
  return [...expanded];
}

// True when a and b are already paired in a difference-mask group:
// one is the base, the other is either its mask layer or a diff layer
// linked to that mask layer.
export function areDifferenceMaskPair(a, b) {
  if (!a || !b || a.id === b.id) return false;
  // Direct image-mask relationship
  if ((a.imageMaskIds || []).includes(b.id) || (b.imageMaskIds || []).includes(a.id)) return true;
  // One is a mask for the other
  if (a.isMaskFor === b.id || b.isMaskFor === a.id) return true;
  // One is a mask layer linked to the other (mask + diff)
  if (a.isMaskFor && (a.linkedIds || []).includes(b.id)) return true;
  if (b.isMaskFor && (b.linkedIds || []).includes(a.id)) return true;
  // One is linked to a mask layer that masks the other (base + diff)
  for (const layer of [a, b]) {
    const other = layer === a ? b : a;
    for (const linkedId of (layer.linkedIds || [])) {
      const linked = State.layers.find(l => l.id === linkedId);
      if (linked?.isMaskFor === other.id) return true;
      if (linked?.imageMaskIds?.includes(other.id)) return true;
    }
  }
  return false;
}

/**
 * Layers a MASK-BRUSH stroke (or fill/clear/invert mask) must paint
 * together with `layer`:
 *   - a plain linked layer paints with its whole link group (legacy
 *     behavior: linked diff copies paint together with their mask);
 *   - the mask layer of a difference mask paints ALONE — its canvas
 *     restricts where its ink cuts the base; erasing the base's own
 *     pixels or rewriting the base's other mask layers there would
 *     destroy the original image the mask is supposed to leave intact;
 *   - a masked base paints alone for the same reason.
 */
export function getPaintGroup(layer) {
  if (!layer) return [];
  const group = getLinkGroup(layer);
  if (layer.isMaskFor) {
    // Brushing a mask layer: keep itself and non-mask layers DIRECTLY
    // linked to it (legacy diff copies); drop the masked base, every
    // sibling mask of the same base, and anything only reachable
    // through the base's own links.
    return group.filter(l =>
      l.id === layer.id ||
      (!l.isMaskFor && l.id !== layer.isMaskFor && (l.linkedIds || []).includes(layer.id))
    );
  }
  if ((layer.imageMaskIds || []).length) {
    // Brushing a masked base: only its own canvas.
    return group.filter(l => l.id === layer.id);
  }
  return group;
}
