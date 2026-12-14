/* ═══════════════════════════════════════════════════════════════════
   Text layout helpers — pure geometry / metrics, no DOM.

   Two kinds of text layers share one tool:

   • line — point type. It hugs its single run of text and a box resize
     scales the glyphs with the box.
   • box  — paragraph type. It wraps at the box width and a box resize
     keeps the glyph size fixed, so only the line breaks move.

   The helpers here are deliberately free of browser APIs so they can be
   unit-tested with node:test; callers pass a measureText function (the
   text editor / properties panel supply a canvas-backed one).
   ═══════════════════════════════════════════════════════════════════ */

export const MIN_TEXT_FONT_SIZE = 8;   // matches the properties-panel size input
export const MIN_TEXT_BOX_DOC = 20;    // smallest box a drag can create, document px
export const MIN_TEXT_DRAG_SCREEN = 4; // below this a press counts as a click

export function isBoxText(layer) {
  return !!layer && layer.isText === true && layer.textMode === 'box';
}

export function isLineText(layer) {
  return !!layer && layer.isText === true && layer.textMode !== 'box';
}

/* ─── TOOL GESTURE: CLICK → LINE, DRAG → BOX ───────────────────────
   Coordinates are overlay (screen) pixels, the same space pointer
   events use; the result is in document pixels with the layer's
   top-left and size clamped onto the page. */
export function resolveTextDrag({
  startX, startY, endX, endY,
  zoom,
  pad = 0,
  canvasW,
  canvasH,
  minDragScreen = MIN_TEXT_DRAG_SCREEN,
  minBox = MIN_TEXT_BOX_DOC,
}) {
  const z = zoom > 0 ? zoom : 1;
  const toDoc = v => v / z - pad;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  const dx = endX - startX;
  const dy = endY - startY;
  const dragged = Math.hypot(dx, dy) >= minDragScreen;

  if (!dragged) {
    // Click: a single-line editor at the click point (same placement as
    // the pre-box tool: a 1600-doc-px run, clamped onto the page).
    const x = clamp(Math.round(toDoc(startX)), 0, Math.max(0, canvasW - 200));
    const y = clamp(Math.round(toDoc(startY)), 0, Math.max(0, canvasH - 100));
    return {
      textMode: 'line',
      x, y,
      width: Math.max(1, Math.min(canvasW - x, 1600)),
      height: 150,
    };
  }

  const x = clamp(Math.round(toDoc(Math.min(startX, endX))), 0, Math.max(0, canvasW - 1));
  const y = clamp(Math.round(toDoc(Math.min(startY, endY))), 0, Math.max(0, canvasH - 1));
  const width = Math.max(minBox, Math.min(Math.round(Math.abs(dx) / z), canvasW - x));
  const height = Math.max(minBox, Math.min(Math.round(Math.abs(dy) / z), canvasH - y));
  return { textMode: 'box', x, y, width, height };
}

/* ─── RESIZE SEMANTICS ─────────────────────────────────────────────
   Line text scales its glyph metrics with the block (the uniform font
   scale sqrt(sx·sy) keeps aspect-preserving corners exact and gives
   edge handles the area-preserving scale). Box text ignores the scale:
   the caller has already changed the box, and the fixed font simply
   reflows at the new width.

   `base` is the snapshot the resize started from so pointermove can
   re-apply the scale every event without compounding it. */
export function scaleTextMetrics(layer, base, sx, sy, minFontSize = MIN_TEXT_FONT_SIZE) {
  if (!layer || !layer.isText) return;
  if (isBoxText(layer)) {
    // Paragraph text: type size stays put. The box dimensions changed and
    // the renderer's cache key is the box size, so the reflow happens
    // without touching the font or the caches here.
    return;
  }
  if (!(sx > 0) || !(sy > 0)) return;
  const k = Math.sqrt(sx * sy);
  if (Math.abs(k - 1) < 1e-9) return;
  const baseSize = base && Number.isFinite(base.textFontSize)
    ? base.textFontSize : layer.textFontSize;
  const baseSpacing = base && Number.isFinite(base.textLetterSpacing)
    ? base.textLetterSpacing : layer.textLetterSpacing;
  layer.textFontSize = Math.max(minFontSize, baseSize * k);
  layer.textLetterSpacing = baseSpacing * k;
  // The font changed: drop the base-render caches so the commit-time
  // re-render actually re-shapes the type (box dimensions alone may not
  // change enough to invalidate them).
  layer._originalCanvas = null;
  layer._exportOriginalCanvas = null;
}

/* ─── WRAPPING / HEIGHT ────────────────────────────────────────────
   A greedy word-wrap that mirrors the renderer's line breaking closely
   enough to predict a box's height while typing: break at the last
   space, or between characters when a single word is wider than the
   box. Explicit newlines always start a new line. */
export function wrapTextLines(text, maxWidth, measureText, letterSpacing = 0) {
  const widthOf = s => measureText(s) + letterSpacing * Math.max(0, [...s].length);
  const limit = Math.max(1, maxWidth);
  const spaceW = widthOf(' ');
  const lines = [];
  const paragraphs = String(text ?? '').split('\n');

  // Break one over-long word between characters so it never overflows.
  const pushBrokenWord = (word) => {
    let chunk = '';
    for (const ch of word) {
      const next = chunk + ch;
      if (chunk && widthOf(next) > limit) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk = next;
      }
    }
    if (chunk) lines.push(chunk);
    return chunk;
  };

  for (const para of paragraphs) {
    if (para === '') { lines.push(''); continue; }
    // Measure each word once (keystrokes re-wrap the whole paragraph).
    const words = para.split(' ');
    let line = '';
    let lineW = 0;
    for (let wi = 0; wi < words.length; wi++) {
      const word = words[wi];
      const wordW = widthOf(word);
      if (!line) {
        if (wordW <= limit) {
          line = word;
          lineW = wordW;
        } else {
          pushBrokenWord(word);
          // The broken pieces are complete lines; a following word starts
          // a fresh line rather than joining the last fragment.
          line = '';
          lineW = 0;
        }
      } else if (lineW + spaceW + wordW <= limit) {
        line += ' ' + word;
        lineW += spaceW + wordW;
      } else {
        lines.push(line);
        line = '';
        lineW = 0;
        if (wordW <= limit) {
          line = word;
          lineW = wordW;
        } else {
          pushBrokenWord(word);
        }
      }
    }
    // A paragraph ending in spaces still occupies its final line; a word
    // that was broken into complete lines has nothing left to push.
    if (line !== '' || lines.length === 0) lines.push(line);
  }
  return lines;
}

/** Height of a wrapped paragraph box, in document pixels. */
export function measureTextBoxHeight({
  text,
  width,
  fontSize,
  lineHeight,
  letterSpacing = 0,
  measureText,
  descenderPad = 0,
}) {
  const value = String(text ?? '');
  const lines = wrapTextLines(value, width, measureText, letterSpacing);
  // A trailing newline opens a new (empty) line in the text, not an extra
  // rendered line — the renderer only draws lines that hold a break.
  const trailing = value.endsWith('\n') ? 1 : 0;
  const count = Math.max(1, lines.length - trailing);
  return Math.ceil(count * fontSize * lineHeight + descenderPad);
}
