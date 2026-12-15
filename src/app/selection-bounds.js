/* ═══════════════════════════════════════════════════════════════════
   Multi-selection bounds — the pure geometry behind the multi-select
   selection outline. When several layers are selected, the dashed
   selection box must sit at the outermost pixel-information border:
   every selected layer's transformed rectangle contributes its four
   corners (rotation and flips applied), and the outline is the
   axis-aligned bounding box of all of them. The furthest point of
   each layer defines the outline.

   Pure functions only — no State, no DOM — so renderer.js can call
   them and node --test can exercise them directly.
   ═══════════════════════════════════════════════════════════════════ */

/* The four corners of a layer's rectangle in document coordinates,
   with the layer's rotation and flips applied (same math as
   Renderer.getHandles, but in unzoomed doc space). Flips mirror the
   rectangle in place, so they never change the corner set — they are
   carried through anyway to stay consistent with the handle math. */
export function layerCornerPoints(layer) {
  if (!layer) return [];
  const cx = layer.x + layer.width / 2;
  const cy = layer.y + layer.height / 2;
  const hw = layer.width / 2;
  const hh = layer.height / 2;
  const angle = (layer.rotation || 0) * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const fx0 = layer.flipH ? -1 : 1;
  const fy0 = layer.flipV ? -1 : 1;
  const pts = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      const fx = fx0 * sx * hw;
      const fy = fy0 * sy * hh;
      pts.push({
        x: cx + fx * cos - fy * sin,
        y: cy + fx * sin + fy * cos,
      });
    }
  }
  return pts;
}

/* Axis-aligned bounding box of every corner of every layer in the
   list. Returns null for an empty list. */
export function selectionBounds(layers) {
  const pts = (layers || []).flatMap(layerCornerPoints);
  if (pts.length === 0) return null;
  const xs = pts.map(p => p.x);
  const ys = pts.map(p => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return {
    x: minX,
    y: minY,
    width: Math.max(...xs) - minX,
    height: Math.max(...ys) - minY,
  };
}
