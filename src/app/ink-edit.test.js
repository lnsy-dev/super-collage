/* ═══════════════════════════════════════════════════════════════════
   Unit tests for the mixed-ink editing helpers (src/app/ink-edit.js).

   The invariants these tests encode: editing a saved mixed ink updates
   the palette entry and every layer record printing with it — color
   references follow the (possibly changed) mix hex, and the stored
   recipe is refreshed on the layers that carry it.
   ═══════════════════════════════════════════════════════════════════ */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fillTint,
  mixInks,
  applyInkChangeToRecord,
  replaceInkInPalette,
  preserveInkRecipes,
} from './ink-edit.js';

/* ─── mixInks ──────────────────────────────────────────────────────── */

test('mixInks: a single full-coverage ink reproduces its own color', () => {
  assert.equal(mixInks([{ hex: '#010101', amount: 100 }]), '#010101');
  assert.equal(mixInks([{ hex: '#0078bf', amount: 100 }]), '#0078bf');
});

test('mixInks: white paper is not an ink and zero coverage contributes nothing', () => {
  assert.equal(mixInks([{ hex: '#FFFFFF', amount: 100 }]), '#ffffff');
  assert.equal(mixInks([
    { hex: '#FFFFFF', amount: 100 },
    { hex: '#010101', amount: 0 },
    { hex: '#0078bf', amount: 0 },
  ]), '#ffffff');
});

test('mixInks: two inks stack subtractively, matching the alpha-weighted multiply', () => {
  // Independent re-derivation of the expected mix for blue 100% + pink 100%.
  const stack = [[0x00, 0x78, 0xbf], [0xff, 0x48, 0xb0]];
  const expected = stack.reduce(
    ([r, g, b], [ir, ig, ib]) => [
      fillTint(r, ir, 1), fillTint(g, ig, 1), fillTint(b, ib, 1),
    ],
    [255, 255, 255],
  ).map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  assert.notEqual(expected.slice(1, 3), 'ff', 'sanity: the mix is not paper white');
  assert.equal(mixInks([
    { hex: '#0078bf', amount: 100 },
    { hex: '#ff48b0', amount: 100 },
  ]), `#${expected}`);
});

test('mixInks: coverage is clamped to 0-100', () => {
  assert.equal(mixInks([{ hex: '#010101', amount: 250 }]), '#010101');
  assert.equal(mixInks([{ hex: '#010101', amount: -20 }]), '#ffffff');
});

/* ─── applyInkChangeToRecord ───────────────────────────────────────── */

const RECIPE = { '#0078bf': 100, '#ff48b0': 60 };

test('applyInkChangeToRecord: retints the layer color and refreshes its recipe', () => {
  const rec = {
    color: '#123abc',
    mixedInks: { '#0078bf': 100, '#ff48b0': 100 },
  };
  const changed = applyInkChangeToRecord(rec, '#123ABC', '#0f0f0f', RECIPE);
  assert.equal(changed, true);
  assert.equal(rec.color, '#0f0f0f');
  assert.deepEqual(rec.mixedInks, RECIPE);
});

test('applyInkChangeToRecord: retints gradient stops, pattern and separation colors', () => {
  const rec = {
    color: '#00FF00',
    gradient: { stops: [{ color: '#00ff00' }, { color: '#111111' }] },
    pattern: { color1: '#00ff00', color2: '#222222' },
    separationColors: ['#00ff00', '#333333'],
  };
  const changed = applyInkChangeToRecord(rec, '#00ff00', '#0f0f0f', RECIPE);
  assert.equal(changed, true);
  assert.equal(rec.color, '#0f0f0f');
  assert.deepEqual(rec.gradient.stops.map(s => s.color), ['#0f0f0f', '#111111']);
  assert.deepEqual(rec.pattern, { color1: '#0f0f0f', color2: '#222222' });
  assert.deepEqual(rec.separationColors, ['#0f0f0f', '#333333']);
});

test('applyInkChangeToRecord: an unchanged hex still refreshes the recipe', () => {
  const rec = { color: '#abcdef', mixedInks: { '#010101': 100 } };
  const changed = applyInkChangeToRecord(rec, '#ABCDEF', '#abcdef', RECIPE);
  assert.equal(changed, true, 'the recipe change counts as a change');
  assert.equal(rec.color, '#abcdef');
  assert.deepEqual(rec.mixedInks, RECIPE);
});

test('applyInkChangeToRecord: layers without mixedInks are only retinted', () => {
  const rec = { color: '#abcdef' };
  const changed = applyInkChangeToRecord(rec, '#abcdef', '#123456', RECIPE);
  assert.equal(changed, true);
  assert.equal(rec.color, '#123456');
  assert.equal(rec.mixedInks, undefined, 'no recipe invented for plain layers');
});

test('applyInkChangeToRecord: unrelated records are untouched and report false', () => {
  const rec = {
    color: '#999999',
    mixedInks: { '#010101': 100 },
    gradient: { stops: [{ color: '#444444' }] },
  };
  assert.equal(applyInkChangeToRecord(rec, '#123abc', '#0f0f0f', RECIPE), false);
  assert.equal(rec.color, '#999999');
  assert.deepEqual(rec.mixedInks, { '#010101': 100 });
});

test('applyInkChangeToRecord: a record with no color field at all is safe', () => {
  const rec = { name: 'Image 1' };
  assert.equal(applyInkChangeToRecord(rec, '#123abc', '#0f0f0f', RECIPE), false);
  assert.deepEqual(rec, { name: 'Image 1' });
});

/* ─── replaceInkInPalette ──────────────────────────────────────────── */

test('replaceInkInPalette: swaps the matching entry, case-insensitively', () => {
  const colors = [
    { name: 'Black', hex: '#010101' },
    { name: 'Purple Sky', hex: '#a53cbb', inks: { '#0078bf': 100 } },
  ];
  const out = replaceInkInPalette(colors, '#A53CBB', {
    name: 'Plum', hex: '#7f2a8f', pantone: '', inks: { '#0078bf': 40 },
  });
  assert.equal(out.length, 2);
  assert.deepEqual(out[1], { name: 'Plum', hex: '#7f2a8f', pantone: '', inks: { '#0078bf': 40 } });
  assert.deepEqual(out[0], colors[0], 'other entries pass through unchanged');
  assert.deepEqual(colors[1], { name: 'Purple Sky', hex: '#a53cbb', inks: { '#0078bf': 100 } },
    'the input array is not mutated');
});

test('replaceInkInPalette: returns the same array when no entry matches', () => {
  const colors = [{ name: 'Black', hex: '#010101' }];
  assert.equal(replaceInkInPalette(colors, '#a53cbb', { name: 'X', hex: '#ffffff' }), colors);
});

/* ─── preserveInkRecipes ──────────────────────────────────────────── */

test('preserveInkRecipes: keeps a recipe when the hex is unchanged', () => {
  const originals = [{ name: 'Purple Sky', hex: '#a53cbb', inks: { '#0078bf': 100 } }];
  const rows = [{ name: 'Plum', hex: '#a53cbb', pantone: '' }];
  const out = preserveInkRecipes(rows, originals);
  assert.deepEqual(out, [{ name: 'Plum', hex: '#a53cbb', pantone: '', inks: { '#0078bf': 100 } }]);
});

test('preserveInkRecipes: drops the recipe when the hex changed', () => {
  const originals = [{ name: 'Purple Sky', hex: '#a53cbb', inks: { '#0078bf': 100 } }];
  const rows = [{ name: 'Purple Sky', hex: '#ff0000', pantone: '' }];
  assert.deepEqual(preserveInkRecipes(rows, originals), rows);
});

test('preserveInkRecipes: plain rows and recipes already present pass through', () => {
  const originals = [{ name: 'Purple Sky', hex: '#a53cbb', inks: { '#0078bf': 100 } }];
  const rows = [
    { name: 'Black', hex: '#010101', pantone: '' },
    { name: 'Already mixed', hex: '#a53cbb', inks: { '#010101': 5 } },
  ];
  assert.deepEqual(preserveInkRecipes(rows, originals), rows);
});

test('preserveInkRecipes: tolerates empty or missing inputs', () => {
  assert.deepEqual(preserveInkRecipes(null, []), []);
  assert.deepEqual(preserveInkRecipes([{ name: 'A', hex: '#111111' }], null),
    [{ name: 'A', hex: '#111111' }]);
});
