/* ═══════════════════════════════════════════════════════════════════
   Unit tests for layer linking (src/app/layer-link-utils.js) and the
   Layer record's link/mask array handling (src/app/layer.js).

   Run with:  node --test src/app/layer-link.test.js

   The invariants these tests encode:
     - A Layer built from another layer's toRecord() must never SHARE
       the source's linkedIds/imageMaskIds arrays: a link added to the
       copy used to land in the original too (the mask layer of a diff
       mask ended up linked to itself), and deleting one of the pair
       left the survivor referencing the deleted id.
     - getPaintGroup: brushing the mask layer of a difference mask (or
       its masked base) paints only that layer's canvas — the base's
       own pixels and the base's other mask layers must never be
       rewritten by a paint stroke on the other half of the pair.
     - Brushing a plain linked layer still paints its whole link group
       (legacy diff-copy ↔ mask sync).
   ═══════════════════════════════════════════════════════════════════ */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Layer } from './layer.js';
import { State } from './state.js';
import {
  linkLayers, unlinkLayers, isLinkedTo,
  getPaintGroup, getScaleGroup, allSelectedAreLinked,
  areDifferenceMaskPair, differenceMaskDeletionIds,
} from './layer-link-utils.js';

function resetState() {
  State.layers = [];
  State.project = null;
  State.pageId = null;
}

function imageLayer(name) {
  return new Layer({ name, width: 100, height: 100, naturalWidth: 100, naturalHeight: 100 });
}

/* ── Layer record arrays are cloned, never aliased ──────────────── */

test('Layer built from another layer\'s record clones linkedIds', () => {
  const src = imageLayer('src');
  const copy = new Layer({ ...src.toRecord(), id: undefined });
  assert.notEqual(copy.linkedIds, src.linkedIds);
  linkLayers(copy, src);
  // The copy is linked to the source; the source's own list must not
  // have grown a self-reference through a shared array.
  assert.deepEqual(src.linkedIds, [copy.id]);
  assert.deepEqual(copy.linkedIds, [src.id]);
});

test('Layer built from another layer\'s record clones imageMaskIds', () => {
  const base = imageLayer('base');
  const mask = imageLayer('mask');
  base.imageMaskIds.push(mask.id);
  mask.isMaskFor = base.id;
  const dup = new Layer({ ...base.toRecord(), id: undefined });
  assert.notEqual(dup.imageMaskIds, base.imageMaskIds);
  dup.imageMaskIds.push('other-id');
  assert.deepEqual(base.imageMaskIds, [mask.id]);
});

test('Layer drops self-references from loaded linkedIds', () => {
  const l = new Layer({ name: 'x', id: 'fixed-id', linkedIds: ['fixed-id', 'other-id'] });
  assert.deepEqual(l.linkedIds, ['other-id']);
});

test('unlinkLayers leaves no self-references behind', () => {
  resetState();
  const a = imageLayer('a');
  const b = imageLayer('b');
  State.layers = [a, b];
  linkLayers(a, b);
  unlinkLayers(a, b);
  assert.deepEqual(a.linkedIds, []);
  assert.deepEqual(b.linkedIds, []);
});

/* ── Difference-mask pair helpers ───────────────────────────────── */

/**
 * Build the new-model difference-mask state: base + mask layer with
 * the image-mask relationship and a base↔mask link, like
 * create-difference-mask sets it up.
 */
function setupDiffMaskPair() {
  resetState();
  const base = imageLayer('base');
  const mask = imageLayer('cover');
  State.layers = [base, mask];
  base.imageMaskIds.push(mask.id);
  mask.isMaskFor = base.id;
  linkLayers(base, mask);
  return { base, mask };
}

/**
 * The full difference-mask overlay: base + mask + the mask's linked
 * color copy ('(diff)'), the three-layer group create-difference-mask
 * builds. Chain: base↔mask↔color.
 */
function setupDiffMaskTrio() {
  resetState();
  const base = imageLayer('base');
  const mask = imageLayer('cover');
  const color = new Layer({ name: 'cover (diff)', width: 100, height: 100, naturalWidth: 100, naturalHeight: 100 });
  State.layers = [base, mask, color];
  base.imageMaskIds.push(mask.id);
  mask.isMaskFor = base.id;
  linkLayers(base, mask);
  linkLayers(color, mask);
  return { base, mask, color };
}

test('difference-mask pair scales as one unit in both directions', () => {
  const { base, mask } = setupDiffMaskPair();
  assert.deepEqual(getScaleGroup(base), [mask]);
  assert.deepEqual(getScaleGroup(mask), [base]);
});

test('painting the mask layer of a difference mask leaves the base alone', () => {
  const { base, mask } = setupDiffMaskPair();
  assert.deepEqual(getPaintGroup(mask), [mask]);
  assert.deepEqual(getPaintGroup(base), [base]);
});

test('painting the mask layer of a difference mask ignores sibling masks', () => {
  const { base, mask } = setupDiffMaskPair();
  // Fan a second mask of the same base out of the (now shared) base:
  // both masks are linked to the base, so the link closure of one mask
  // reaches the other — painting must still not cross.
  const mask2 = imageLayer('cover 2');
  State.layers.push(mask2);
  base.imageMaskIds.push(mask2.id);
  mask2.isMaskFor = base.id;
  linkLayers(base, mask2);
  assert.deepEqual(getPaintGroup(mask), [mask]);
  assert.deepEqual(getPaintGroup(mask2), [mask2]);
  // Scaling still reaches the whole family through the base.
  const scaleGroup = getScaleGroup(mask);
  assert.equal(scaleGroup.includes(base), true);
  assert.equal(scaleGroup.includes(mask2), true);
});

test('painting the mask layer ignores layers linked to the base only', () => {
  const { base, mask } = setupDiffMaskPair();
  // A user link between the base and a decorative layer must not make
  // a brush stroke on the mask layer paint the decoration's canvas.
  const decor = imageLayer('decor');
  State.layers.push(decor);
  linkLayers(base, decor);
  assert.deepEqual(getPaintGroup(mask), [mask]);
});

/* ── Legacy diff-copy ↔ mask sync still paints together ─────────── */

test('legacy diff copy and its mask paint together', () => {
  resetState();
  const base = imageLayer('base');
  const mask = imageLayer('cover');
  const diff = new Layer({ name: 'cover (diff)', width: 100, height: 100 });
  State.layers = [base, mask, diff];
  base.imageMaskIds.push(mask.id);
  mask.isMaskFor = base.id;
  linkLayers(diff, mask);
  const paintGroup = getPaintGroup(diff);
  assert.equal(paintGroup.includes(diff), true);
  assert.equal(paintGroup.includes(mask), true);
  assert.equal(paintGroup.includes(base), false);
});

/* ── Link button state helpers ──────────────────────────────────── */

test('allSelectedAreLinked tracks pairwise links', () => {
  resetState();
  const a = imageLayer('a');
  const b = imageLayer('b');
  State.layers = [a, b];
  assert.equal(allSelectedAreLinked([a.id, b.id]), false);
  linkLayers(a, b);
  assert.equal(allSelectedAreLinked([a.id, b.id]), true);
  assert.equal(isLinkedTo(a, b), true);
  unlinkLayers(a, b);
  assert.equal(isLinkedTo(a, b), false);
});

/* ── Difference-mask overlay: base + mask + color copy ──────────── */

test('difference-mask trio scales as one unit from any member', () => {
  const { base, mask, color } = setupDiffMaskTrio();
  // The chain base↔mask↔color must reach every member from every
  // member, so the mask and its color stay glued over the base.
  assert.deepEqual(getScaleGroup(base), [mask, color]);
  assert.deepEqual(getScaleGroup(mask), [base, color]);
  assert.deepEqual(getScaleGroup(color), [mask, base]);
});

test('brushing the mask of a difference mask paints its color copy too', () => {
  const { base, mask, color } = setupDiffMaskTrio();
  const paintGroup = getPaintGroup(mask);
  assert.equal(paintGroup.includes(mask), true);
  // The color copy paints with the mask so its visible color stays in
  // sync with the mask's cut.
  assert.equal(paintGroup.includes(color), true);
  assert.equal(paintGroup.includes(base), false);
});

test('brushing the color copy paints the mask too, never the base', () => {
  const { base, mask, color } = setupDiffMaskTrio();
  const paintGroup = getPaintGroup(color);
  assert.equal(paintGroup.includes(color), true);
  assert.equal(paintGroup.includes(mask), true);
  assert.equal(paintGroup.includes(base), false);
});

test('brushing the masked base paints only the base', () => {
  const { base, mask, color } = setupDiffMaskTrio();
  assert.deepEqual(getPaintGroup(base), [base]);
});

test('difference-mask pair detection covers all three member pairs', () => {
  const { base, mask, color } = setupDiffMaskTrio();
  assert.equal(areDifferenceMaskPair(base, mask), true);
  assert.equal(areDifferenceMaskPair(mask, color), true);
  assert.equal(areDifferenceMaskPair(base, color), true);
});

/* ── Difference-mask deletion cascade ───────────────────────────── */

test('deleting the mask deletes its color copies, keeps the base', () => {
  const { base, mask, color } = setupDiffMaskTrio();
  const ids = differenceMaskDeletionIds([mask.id]);
  assert.equal(ids.includes(mask.id), true);
  assert.equal(ids.includes(color.id), true);
  assert.equal(ids.includes(base.id), false);
});

test('deleting a color copy deletes its mask too, keeps the base', () => {
  const { base, mask, color } = setupDiffMaskTrio();
  const ids = differenceMaskDeletionIds([color.id]);
  assert.equal(ids.includes(color.id), true);
  assert.equal(ids.includes(mask.id), true);
  assert.equal(ids.includes(base.id), false);
});

test('deleting the masked base deletes neither mask nor color copy', () => {
  const { base, mask, color } = setupDiffMaskTrio();
  assert.deepEqual(differenceMaskDeletionIds([base.id]), [base.id]);
});

test('deleting one color copy deletes every sibling copy through the mask', () => {
  const { base, mask, color } = setupDiffMaskTrio();
  const color2 = new Layer({ name: 'cover (diff) 2', width: 100, height: 100 });
  State.layers.push(color2);
  linkLayers(color2, mask);
  const ids = differenceMaskDeletionIds([color.id]);
  assert.equal(ids.includes(color2.id), true);
  assert.equal(ids.includes(mask.id), true);
  assert.equal(ids.includes(base.id), false);
});

test('plain user links never cascade deletions', () => {
  resetState();
  const a = imageLayer('a');
  const b = imageLayer('b');
  State.layers = [a, b];
  linkLayers(a, b);
  assert.deepEqual(differenceMaskDeletionIds([a.id]), [a.id]);
});

test('a plain image mask without color copies deletes alone', () => {
  resetState();
  const base = imageLayer('base');
  const mask = imageLayer('mask');
  State.layers = [base, mask];
  base.imageMaskIds.push(mask.id);
  mask.isMaskFor = base.id;
  // create-image-mask does not link the pair — no cascade either way.
  assert.deepEqual(differenceMaskDeletionIds([mask.id]), [mask.id]);
  assert.deepEqual(differenceMaskDeletionIds([base.id]), [base.id]);
});

test('a masked base linked to an unrelated mask is not treated as a color copy', () => {
  resetState();
  const base = imageLayer('base');
  const mask = imageLayer('mask');
  const otherMask = imageLayer('other mask');
  const otherBase = imageLayer('other base');
  State.layers = [base, mask, otherMask, otherBase];
  base.imageMaskIds.push(mask.id);
  mask.isMaskFor = base.id;
  otherBase.imageMaskIds.push(otherMask.id);
  otherMask.isMaskFor = otherBase.id;
  // User-linked: the masked base is also linked to another base's mask.
  // Deleting the base must not cascade into that other mask…
  linkLayers(base, otherMask);
  assert.deepEqual(differenceMaskDeletionIds([base.id]), [base.id]);
  // …and deleting that other mask must not cascade into the base.
  assert.deepEqual(differenceMaskDeletionIds([otherMask.id]), [otherMask.id]);
});
