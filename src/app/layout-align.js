/* ═══════════════════════════════════════════════════════════════════
   Layout alignment (Layout → Center Horizontally / Center Vertically)

   Pure geometry behind the "align to the selection's average center"
   actions. Unlike the page-centering actions (center-horizontal /
   center-vertical, which center the selection's union bounding box on
   the page), these align every selected layer's own center to the
   average of the selected layers' centers:

     - horizontal: all centers share one x (the mean of the centers' x)
     - vertical:   all centers share one y (the mean of the centers' y)

   Positions are PAGE coordinates. Locked layers are skipped entirely:
   they neither move nor contribute to the average, since moving them is
   not allowed. A single (unlocked) layer is already at its own average,
   so the result is a no-op. ═══════════════════════════════════════════ */

/**
 * Resolve the layers a menu action should operate on, mirroring the
 * selection convention used elsewhere: multi-selection ids first, then
 * the single selected id.
 */
export function selectedLayers(layers, selectedIds = [], selectedId = null) {
  const ids = selectedIds && selectedIds.length
    ? selectedIds
    : (selectedId ? [selectedId] : []);
  return ids
    .map(id => (layers || []).find(l => l.id === id))
    .filter(Boolean);
}

function movableLayers(layers) {
  return (layers || []).filter(l => l && !l.locked);
}

/**
 * Mean center coordinate of the movable layers along `axis`
 * ('horizontal' → x centers, 'vertical' → y centers). Returns null when
 * no movable layer is supplied.
 */
export function averageCenter(layers, axis) {
  const movable = movableLayers(layers);
  if (!movable.length) return null;
  const vertical = axis === 'vertical';
  const posKey = vertical ? 'y' : 'x';
  const sizeKey = vertical ? 'height' : 'width';
  const sum = movable.reduce((acc, l) => acc + l[posKey] + l[sizeKey] / 2, 0);
  return sum / movable.length;
}

/**
 * New positions that align each movable layer's center to the average
 * center. Returns [{ layer, x, y }] — the axis not being aligned keeps
 * its current value. Fewer than two movable layers yields [] (a single
 * layer's center already is the average, so there is nothing to move).
 */
export function alignedPositions(layers, axis) {
  const vertical = axis === 'vertical';
  const movable = movableLayers(layers);
  if (movable.length < 2) return [];
  const center = averageCenter(movable, axis);
  return movable.map(l => ({
    layer: l,
    x: vertical ? l.x : center - l.width / 2,
    y: vertical ? center - l.height / 2 : l.y,
  }));
}
