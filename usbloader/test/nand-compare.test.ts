// nand-compare on small synthetic reads (no dump data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOOT_MAGIC, compareReads, comparePage, PAGE_BYTES } from '../nand-compare.ts';

const page = (fill: number) => new Uint8Array(PAGE_BYTES).fill(fill);

test('nand-compare: page verdicts', () => {
  assert.equal(comparePage(page(1), page(1)), 'identical');
  assert.equal(comparePage(page(1), page(0xff)), 'erased-one-side');
  assert.equal(comparePage(page(0xff), page(2)), 'erased-one-side');
  assert.equal(comparePage(page(1), page(2)), 'data-differs');
});

test('nand-compare: counts pages and flags data that differs', () => {
  const pages = 4;
  const sides = [new Uint8Array(pages * PAGE_BYTES).fill(7), new Uint8Array(pages * PAGE_BYTES).fill(7)];
  for (const s of sides) s.set(BOOT_MAGIC, 0);
  sides[1].fill(0xff, 1 * PAGE_BYTES, 2 * PAGE_BYTES); // erased on one side
  sides[1][3 * PAGE_BYTES + 5] = 9; // data differs
  const r = compareReads((side, offset, into) => {
    into.set(sides[side].subarray(offset, offset + into.length));
    return into.length;
  }, [sides[0].length, sides[1].length]);
  assert.equal(r.pages, 4);
  assert.equal(r.identical, 2);
  assert.equal(r.erasedOneSide, 1);
  assert.deepEqual(r.dataDiffers, [3]);
  assert.deepEqual(r.bootMagic, [true, true]);
  assert.equal(r.validated, false, 'too small, and one page differs');
});
