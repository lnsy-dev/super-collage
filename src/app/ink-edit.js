/* ═══════════════════════════════════════════════════════════════════
   Ink editing — pure helpers for saved mixed inks
   ═══════════════════════════════════════════════════════════════════

   A "mixed ink" is a palette entry that stores the subtractive recipe
   that produced it (`inks`: palette hex → coverage 0–100). Editing such
   an entry in the Mix Ink window must update the palette color and
   retint every layer that prints with it.

   This module holds the testable, DOM-free core of that flow:

   • mixInks / fillTint — the subtractive mix simulation (moved here so
     unit tests can import it without pulling in the app's DOM modules).

   • applyInkChangeToRecord — retints a layer record's color references
     and refreshes the stored recipe on layers that print with the ink.

   • replaceInkInPalette — swaps one entry in a palette array by hex.

   • preserveInkRecipes — keeps recipes alive across an Edit Colors
     apply, which otherwise rewrites every entry and would drop them.
   ═══════════════════════════════════════════════════════════════════ */

import { hexToRgb, rgbToHex } from '../utils/color.js';

/** One ink's tint over a channel value: multiply, alpha weighted. */
export function fillTint(v, ink, amount) {
  return v * (1 - amount * (1 - ink / 255));
}

/**
 * Simulate the subtractive mix of risograph inks. Each ink contributes
 * a coverage (0-100); inks multiply over paper, matching the alpha
 * weighted multiply used by blend_subtractive in the WASM module, so a
 * 100% coverage stack looks like the same inks printed on top of each
 * other.
 * @param {Array<{hex: string, amount: number}>} inks
 */
export function mixInks(inks) {
  let r = 255, g = 255, b = 255;
  for (const { hex, amount } of inks) {
    if (hex.toUpperCase() === '#FFFFFF') continue;
    const a = Math.max(0, Math.min(100, amount)) / 100;
    if (a <= 0) continue;
    const { r: ir, g: ig, b: ib } = hexToRgb(hex);
    r = fillTint(r, ir, a);
    g = fillTint(g, ig, a);
    b = fillTint(b, ib, a);
  }
  return rgbToHex(r, g, b);
}

/**
 * Apply a mixed-ink edit to a layer record: retint every color that
 * referenced the ink's old hex (layer color, gradient stops, pattern
 * colors, separation colors) and refresh the stored recipe on records
 * that print with the ink. Mutates the record in place.
 * @param {object} rec - layer record (or live Layer instance)
 * @param {string} oldHex - palette hex the ink had before the edit
 * @param {string} newHex - palette hex the ink has after the edit
 * @param {Object<string, number>} inks - the edited recipe
 * @returns {boolean} true when anything in the record changed
 */
export function applyInkChangeToRecord(rec, oldHex, newHex, inks) {
  let changed = false;
  const oldKey = oldHex.toUpperCase();
  const newKey = newHex.toUpperCase();
  const replace = hex => {
    if (hex && hex.toUpperCase() === oldKey) {
      changed = true;
      return newHex;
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
  // Recipe refresh: any record printing in this ink (its color now
  // matches the ink's hex) carries the recipe for export decomposition.
  if (rec.mixedInks && rec.color && rec.color.toUpperCase() === newKey) {
    rec.mixedInks = { ...inks };
    changed = true;
  }
  return changed;
}

/**
 * Return a new palette array with the entry at `oldHex` replaced by
 * `updated` (case-insensitive). The input array is left untouched; when
 * no entry matches, the original array is returned so callers can tell
 * "not found" apart from "found".
 * @param {Array<{hex: string}>} colors
 * @param {string} oldHex
 * @param {{name: string, hex: string, pantone?: string, inks?: object}} updated
 * @returns {Array} a new array when the entry was replaced, else `colors`
 */
export function replaceInkInPalette(colors, oldHex, updated) {
  let found = false;
  const out = (colors || []).map(c => {
    if (c && c.hex && c.hex.toUpperCase() === oldHex) {
      found = true;
      return { ...updated, inks: updated.inks ? { ...updated.inks } : undefined };
    }
    return c;
  });
  return found ? out : colors;
}

/**
 * Carry mixed-ink recipes over an Edit Colors apply: entries whose hex
 * is unchanged from the original palette keep their stored recipe. The
 * manager edits hex/name only, so a re-tinted hex can no longer trust
 * its old recipe (and is dropped, leaving a plain color).
 * @param {Array<{hex: string}>} newColors - the rows about to be applied
 * @param {Array<{hex: string, inks?: object}>} originals - palette as shown
 * @returns {Array} newColors with recipes reattached where still valid
 */
export function preserveInkRecipes(newColors, originals) {
  const recipes = new Map(
    (originals || [])
      .filter(c => c && c.hex && c.inks)
      .map(c => [c.hex.toUpperCase(), c.inks]),
  );
  return (newColors || []).map(c => {
    const recipe = c && c.hex ? recipes.get(c.hex.toUpperCase()) : null;
    return recipe && !c.inks ? { ...c, inks: { ...recipe } } : c;
  });
}
