/* ═══════════════════════════════════════════════════════════════════
   Unit tests for selection alignment (src/app/layout-align.js), the
   geometry behind Layout → Center Horizontally / Center Vertically.

   Run with:  node --test src/app/layout-align.test.js

   The invariant these tests encode: for n selected (unlocked) layers,
   every layer's own center is moved to the average of those centers —
   horizontally all x centers match, vertically all y centers match —
   while the other axis and locked layers stay untouched. A single
   layer is a no-op (its center is already the average).
   ═══════════════════════════════════════════════════════════════════ */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selectedLayers, averageCenter, alignedPositions,
} from './layout-align.js';

function layer(id, x, y, width, height, locked = false) {
  return { id, x, y, width, height, locked };
}

function centerX(l) { return l.x + l.width / 2; }
function centerY(l) { return l.y + l.height / 2; }

function assertClose(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9,
    `${actual} is not close to ${expected}`);
}

function byId(moves) {
  return new Map(moves.map(m => [m.layer.id, m]));
}

/* ── Selection resolution ──────────────────────────────────────── */

test('selectedLayers prefers the multi-selection', () => {
  const a = layer('a', 0, 0, 10, 10);
  const b = layer('b', 0, 0, 10, 10);
  const c = layer('c', 0, 0, 10, 10);
  const picked = selectedLayers([a, b, c], ['a', 'c'], 'b');
  assert.deepEqual(picked.map(l => l.id), ['a', 'c']);
});

test('selectedLayers falls back to the single selected id', () => {
  const a = layer('a', 0, 0, 10, 10);
  const b = layer('b', 0, 0, 10, 10);
  const picked = selectedLayers([a, b], [], 'b');
  assert.deepEqual(picked.map(l => l.id), ['b']);
});

test('selectedLayers ignores unknown ids and empty selections', () => {
  const a = layer('a', 0, 0, 10, 10);
  assert.deepEqual(selectedLayers([a], ['missing'], null), []);
  assert.deepEqual(selectedLayers([a], [], null), []);
  assert.deepEqual(selectedLayers([a], ['a', 'missing'], null).map(l => l.id), ['a']);
});

/* ── Average center ────────────────────────────────────────────── */

test('averageCenter means the layer centers, not the bounding box', () => {
  // Centers: 50, 400 → mean 225. A union-box center would be 200.
  const a = layer('a', 0, 0, 100, 100);
  const b = layer('b', 300, 0, 200, 100);
  assert.equal(averageCenter([a, b], 'horizontal'), 225);
  assert.equal(averageCenter([a, b], 'vertical'), 50);
});

test('averageCenter is null with no movable layers', () => {
  assert.equal(averageCenter([], 'horizontal'), null);
  assert.equal(averageCenter([layer('a', 0, 0, 10, 10, true)], 'horizontal'), null);
});

test('averageCenter skips locked layers', () => {
  const a = layer('a', 0, 0, 100, 100);        // cx 50
  const locked = layer('b', 900, 0, 100, 100, true); // would pull to 475
  const c = layer('c', 200, 0, 100, 100);      // cx 250
  assert.equal(averageCenter([a, locked, c], 'horizontal'), 150);
});

/* ── Horizontal alignment ──────────────────────────────────────── */

test('aligning two layers horizontally equalizes their x centers', () => {
  const a = layer('a', 0, 10, 100, 100);   // cx 50
  const b = layer('b', 300, 20, 200, 50);  // cx 400
  const moves = byId(alignedPositions([a, b], 'horizontal'));

  assert.equal(moves.size, 2);
  assertClose(centerX({ ...a, ...moves.get('a') }), 225);
  assertClose(centerX({ ...b, ...moves.get('b') }), 225);
  // The other axis is preserved.
  assert.equal(moves.get('a').y, 10);
  assert.equal(moves.get('b').y, 20);
});

test('aligning n layers horizontally lands every center on the mean', () => {
  const layers = [
    layer('a', 0, 0, 100, 40),    // cx 50
    layer('b', 120, 0, 60, 40),   // cx 150
    layer('c', 400, 0, 200, 40),  // cx 500
    layer('d', -50, 0, 30, 40),   // cx -35
  ];
  const mean = (50 + 150 + 500 - 35) / 4;
  const moves = byId(alignedPositions(layers, 'horizontal'));

  assert.equal(moves.size, layers.length);
  for (const l of layers) {
    assertClose(centerX({ ...l, ...moves.get(l.id) }), mean);
    assert.equal(moves.get(l.id).y, l.y);
  }
});

test('horizontal alignment of unequal widths uses the average center', () => {
  // Centers 5, 10, 15 → mean 10. New x: 5, 0, -5.
  const layers = [
    layer('a', 0, 0, 10, 10),
    layer('b', 0, 0, 20, 10),
    layer('c', 0, 0, 30, 10),
  ];
  const moves = byId(alignedPositions(layers, 'horizontal'));
  assert.equal(moves.get('a').x, 5);
  assert.equal(moves.get('b').x, 0);
  assert.equal(moves.get('c').x, -5);
});

/* ── Vertical alignment ────────────────────────────────────────── */

test('aligning two layers vertically equalizes their y centers', () => {
  const a = layer('a', 10, 10, 100, 40);   // cy 30
  const b = layer('b', 20, 100, 50, 20);   // cy 110
  const moves = byId(alignedPositions([a, b], 'vertical'));

  assert.equal(moves.size, 2);
  assertClose(centerY({ ...a, ...moves.get('a') }), 70);
  assertClose(centerY({ ...b, ...moves.get('b') }), 70);
  // The other axis is preserved.
  assert.equal(moves.get('a').x, 10);
  assert.equal(moves.get('b').x, 20);
});

test('aligning n layers vertically lands every center on the mean', () => {
  const layers = [
    layer('a', 0, 10, 40, 40),   // cy 30
    layer('b', 0, 100, 40, 20),  // cy 110
    layer('c', 0, 0, 40, 60),    // cy 30
  ];
  const mean = (30 + 110 + 30) / 3;
  const moves = byId(alignedPositions(layers, 'vertical'));

  assert.equal(moves.size, 3);
  for (const l of layers) {
    assertClose(centerY({ ...l, ...moves.get(l.id) }), mean);
    assert.equal(moves.get(l.id).x, l.x);
  }
});

/* ── Edge cases ────────────────────────────────────────────────── */

test('a single layer is a no-op', () => {
  const a = layer('a', 37, 91, 100, 100);
  assert.deepEqual(alignedPositions([a], 'horizontal'), []);
  assert.deepEqual(alignedPositions([a], 'vertical'), []);
});

test('no layers is a no-op', () => {
  assert.deepEqual(alignedPositions([], 'horizontal'), []);
  assert.deepEqual(alignedPositions([], 'vertical'), []);
});

test('locked layers neither move nor affect the average', () => {
  const a = layer('a', 0, 0, 100, 100);             // cx 50
  const locked = layer('b', 900, 0, 100, 100, true); // stays at cx 950
  const c = layer('c', 200, 0, 100, 100);           // cx 250
  const moves = byId(alignedPositions([a, locked, c], 'horizontal'));

  assert.equal(moves.size, 2);
  assert.equal(moves.has('b'), false);
  // Mean of the unlocked centers only: (50 + 250) / 2 = 150.
  assertClose(centerX({ ...a, ...moves.get('a') }), 150);
  assertClose(centerX({ ...c, ...moves.get('c') }), 150);
  // The locked layer keeps its original position.
  assert.equal(locked.x, 900);
});

test('all-locked selection is a no-op', () => {
  const layers = [
    layer('a', 0, 0, 10, 10, true),
    layer('b', 50, 50, 10, 10, true),
  ];
  assert.deepEqual(alignedPositions(layers, 'horizontal'), []);
  assert.deepEqual(alignedPositions(layers, 'vertical'), []);
});

test('alignedPositions does not mutate its input', () => {
  const a = layer('a', 0, 0, 100, 100);
  const b = layer('b', 300, 40, 100, 100);
  const before = JSON.parse(JSON.stringify([a, b]));
  alignedPositions([a, b], 'horizontal');
  alignedPositions([a, b], 'vertical');
  assert.deepEqual([a, b], before);
});

test('an unknown axis behaves like horizontal', () => {
  const a = layer('a', 0, 0, 100, 100);
  const b = layer('b', 300, 40, 100, 100);
  const moves = byId(alignedPositions([a, b], 'sideways'));
  assertClose(centerX({ ...a, ...moves.get('a') }), 200);
  assert.equal(moves.get('a').y, 0);
});
