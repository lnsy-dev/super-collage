import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveTextDrag,
  scaleTextMetrics,
  wrapTextLines,
  measureTextBoxHeight,
  isBoxText,
  isLineText,
  MIN_TEXT_BOX_DOC,
} from './text-layout.js';

const measure = s => String(s).length * 10;

test.describe('resolveTextDrag — click makes point type, drag makes a box', () => {
  test('a click returns a single-line layer at the click point', () => {
    const plan = resolveTextDrag({
      startX: 50, startY: 60, endX: 51, endY: 60,
      zoom: 0.5, pad: 10, canvasW: 3000, canvasH: 5000,
    });
    assert.equal(plan.textMode, 'line');
    // (50 / 0.5) - 10 = 90, (60 / 0.5) - 10 = 110
    assert.equal(plan.x, 90);
    assert.equal(plan.y, 110);
    assert.equal(plan.width, 1600);
    assert.equal(plan.height, 150);
  });

  test('a click is clamped onto the page', () => {
    const plan = resolveTextDrag({
      startX: 5000, startY: 9000, endX: 5000, endY: 9000,
      zoom: 1, pad: 0, canvasW: 1000, canvasH: 800,
    });
    assert.equal(plan.textMode, 'line');
    assert.equal(plan.x, 800);
    assert.equal(plan.y, 700);
    assert.equal(plan.width, 200);
  });

  test('a drag returns a box normalized to the drag rectangle', () => {
    const plan = resolveTextDrag({
      startX: 200, startY: 400, endX: 100, endY: 100,
      zoom: 1, pad: 0, canvasW: 3000, canvasH: 5000,
    });
    assert.equal(plan.textMode, 'box');
    assert.deepEqual(
      { x: plan.x, y: plan.y, width: plan.width, height: plan.height },
      { x: 100, y: 100, width: 100, height: 300 },
    );
  });

  test('a tiny drag still creates a box with the minimum size', () => {
    const plan = resolveTextDrag({
      startX: 100, startY: 100, endX: 106, endY: 100,
      zoom: 1, pad: 0, canvasW: 3000, canvasH: 5000,
    });
    assert.equal(plan.textMode, 'box');
    assert.equal(plan.width, MIN_TEXT_BOX_DOC);
    assert.equal(plan.height, MIN_TEXT_BOX_DOC);
  });

  test('a sub-threshold jitter is treated as a click', () => {
    const plan = resolveTextDrag({
      startX: 100, startY: 100, endX: 102, endY: 101,
      zoom: 1, pad: 0, canvasW: 3000, canvasH: 5000,
    });
    assert.equal(plan.textMode, 'line');
  });
});

test.describe('scaleTextMetrics — resize semantics per text mode', () => {
  test('line type scales its font and letter spacing with the block', () => {
    const layer = { isText: true, textMode: 'line', textFontSize: 100, textLetterSpacing: 2 };
    scaleTextMetrics(layer, { textFontSize: 100, textLetterSpacing: 2 }, 4, 1);
    assert.equal(layer.textFontSize, 200); // sqrt(4 * 1) = 2
    assert.equal(layer.textLetterSpacing, 4);
  });

  test('line type never shrinks below the minimum font size', () => {
    const layer = { isText: true, textMode: 'line', textFontSize: 20, textLetterSpacing: 0 };
    scaleTextMetrics(layer, { textFontSize: 20, textLetterSpacing: 0 }, 0.01, 0.01);
    assert.equal(layer.textFontSize, 8);
  });

  test('line type leaves the caches dirty so it re-renders', () => {
    const layer = {
      isText: true, textMode: 'line', textFontSize: 100, textLetterSpacing: 0,
      _originalCanvas: {}, _exportOriginalCanvas: {},
    };
    scaleTextMetrics(layer, layer, 2, 2);
    assert.equal(layer._originalCanvas, null);
    assert.equal(layer._exportOriginalCanvas, null);
  });

  test('box type keeps font size and letter spacing fixed (wrap-only resize)', () => {
    const layer = {
      isText: true, textMode: 'box', textFontSize: 96, textLetterSpacing: 3,
      _originalCanvas: {}, _exportOriginalCanvas: {},
    };
    scaleTextMetrics(layer, { textFontSize: 96, textLetterSpacing: 3 }, 8, 0.5);
    assert.equal(layer.textFontSize, 96);
    assert.equal(layer.textLetterSpacing, 3);
  });

  test('non-text layers are untouched', () => {
    const layer = { isText: false, textFontSize: 96, textLetterSpacing: 0 };
    scaleTextMetrics(layer, layer, 3, 3);
    assert.equal(layer.textFontSize, 96);
  });

  test('mode predicates distinguish the two text kinds', () => {
    assert.equal(isBoxText({ isText: true, textMode: 'box' }), true);
    assert.equal(isBoxText({ isText: true, textMode: 'line' }), false);
    assert.equal(isLineText({ isText: true, textMode: 'line' }), true);
    assert.equal(isLineText({ isText: false }), false);
  });
});

test.describe('wrapTextLines / measureTextBoxHeight', () => {
  test('wraps at spaces to fit the width', () => {
    assert.deepEqual(wrapTextLines('one two three', 70, measure), ['one two', 'three']);
  });

  test('honours explicit line breaks', () => {
    assert.deepEqual(wrapTextLines('a\nb', 100, measure), ['a', 'b']);
  });

  test('breaks a single word wider than the box between characters', () => {
    assert.deepEqual(wrapTextLines('abcdef', 25, measure), ['ab', 'cd', 'ef']);
  });

  test('includes letter spacing in the measured width', () => {
    // Each glyph gets +2, so "abc" scores 30 + 6 = 36 > 35 at the third char.
    assert.deepEqual(wrapTextLines('abc', 35, measure, 2), ['ab', 'c']);
  });

  test('measures the height from the wrapped line count', () => {
    const h = measureTextBoxHeight({
      text: 'one two three',
      width: 70,
      fontSize: 10,
      lineHeight: 2,
      measureText: measure,
    });
    assert.equal(h, 40); // two lines × 10 × 2
  });

  test('a trailing newline does not add a rendered line', () => {
    const h = measureTextBoxHeight({
      text: 'one\n',
      width: 100,
      fontSize: 10,
      lineHeight: 1.5,
      measureText: measure,
    });
    assert.equal(h, 15);
  });

  test('empty text still measures one line tall', () => {
    const h = measureTextBoxHeight({
      text: '',
      width: 100,
      fontSize: 10,
      lineHeight: 1.5,
      measureText: measure,
    });
    assert.equal(h, 15);
  });

  test('descender padding keeps the last line inside the box', () => {
    const h = measureTextBoxHeight({
      text: 'one',
      width: 100,
      fontSize: 10,
      lineHeight: 1.5,
      measureText: measure,
      descenderPad: 3.5,
    });
    assert.equal(h, 19);
  });
});
