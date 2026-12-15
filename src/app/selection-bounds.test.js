/* ═══════════════════════════════════════════════════════════════════
   Unit tests for multi-selection bounds (src/app/selection-bounds.js),
   the geometry behind the multi-select selection outline.

   Run with:  node --test src/app/selection-bounds.test.js

   The invariant these tests encode: for n selected layers, the
   selection outline is the axis-aligned bounding box of every
   selected layer's transformed (rotated, flipped) rectangle — the
   furthest point of each layer defines the outline. Rotation must
   grow the box to the rotated extent, and the box must stay centered
   on a lone rotated layer's center.
   ═══════════════════════════════════════════════════════════════════ */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layerCornerPoints, selectionBounds } from './selection-bounds.js';

function layer(x, y, width, height, extra = {}) {
  return { x, y, width, height, ...extra };
}

function assertClose(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9,
    `${actual} is not close to ${expected}`);
}

/* ── Axis-aligned layers ───────────────────────────────────────── */

test('union of two axis-aligned layers spans both extents', () => {
  const b = selectionBounds([
    layer(100, 200, 50, 40),
    layer(300, 500, 80, 60),
  ]);
  assert.equal(b.x, 100);
  assert.equal(b.y, 200);
  assert.equal(b.width, 280);
  assert.equal(b.height, 360);
});

test('union of three layers reaches the furthest point of each', () => {
  const b = selectionBounds([
    layer(10, 10, 20, 20),    // top-left-most
    layer(900, 400, 30, 30),  // right-most
    layer(500, 800, 40, 40),  // bottom-most
  ]);
  assert.equal(b.x, 10);
  assert.equal(b.y, 10);
  assert.equal(b.width, 920);
  assert.equal(b.height, 830);
});

test('overlapping layers produce the enclosing box', () => {
  const b = selectionBounds([
    layer(0, 0, 100, 100),
    layer(50, 50, 100, 100),
  ]);
  assert.deepEqual(b, { x: 0, y: 0, width: 150, height: 150 });
});

/* ── Degenerate input ──────────────────────────────────────────── */

test('empty selection yields null', () => {
  assert.equal(selectionBounds([]), null);
  assert.equal(selectionBounds(null), null);
});

test('a null entry in the list is ignored', () => {
  const b = selectionBounds([null, layer(10, 10, 20, 20)]);
  assert.deepEqual(b, { x: 10, y: 10, width: 20, height: 20 });
});

/* ── Single layer ──────────────────────────────────────────────── */

test('a single axis-aligned layer is its own bounding box', () => {
  const b = selectionBounds([layer(137, 211, 150, 90)]);
  assert.deepEqual(b, { x: 137, y: 211, width: 150, height: 90 });
});

/* ── Rotation ──────────────────────────────────────────────────── */

test('a 45°-rotated square grows the box to the rotated extent', () => {
  const side = 100;
  const diag = side * Math.SQRT2;
  const l = layer(1000, 1000, side, side, { rotation: 45 });
  const b = selectionBounds([l]);
  assertClose(b.width, diag);
  assertClose(b.height, diag);
  // The box stays centered on the layer's own center.
  assertClose(b.x + b.width / 2, 1050);
  assertClose(b.y + b.height / 2, 1050);
});

test('unrotated layers inside a rotation keep their corners covered', () => {
  // A rotated layer sticking out on the left/top must extend the union
  // beyond the axis-aligned layers.
  const l = layer(0, 0, 100, 100);
  const rot = layer(400, 0, 100, 100, { rotation: 45 });
  const b = selectionBounds([l, rot]);
  assert.equal(b.x, 0);
  // Right extent: the rotated square's center x (450) plus half its
  // rotated width (100·√2 / 2).
  assertClose(b.width, 450 + 50 * Math.SQRT2);
});

test('corner points of an unrotated layer are its four corners', () => {
  const pts = layerCornerPoints(layer(10, 20, 30, 40));
  assert.equal(pts.length, 4);
  const xs = new Set(pts.map(p => p.x));
  const ys = new Set(pts.map(p => p.y));
  assert.deepEqual([...xs].sort(), [10, 40]);
  assert.deepEqual([...ys].sort(), [20, 60]);
});

test('flips never change the corner set of a layer', () => {
  const plain = layer(50, 50, 40, 30);
  const flipped = layer(50, 50, 40, 30, { flipH: true, flipV: true });
  const a = selectionBounds([plain]);
  const b = selectionBounds([flipped]);
  assert.deepEqual(a, b);
});
