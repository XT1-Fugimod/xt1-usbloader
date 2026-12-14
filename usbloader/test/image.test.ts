import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { loadImage } from '../image.ts';
import { loadStockUnits, verifyHooks, type StockBlock } from '../stock.ts';
import { CODE_BASE, fixtureImage, stockCode } from './fixture.ts';

// Real x70view image and decoded stock units, when this machine has them.
const IMAGE = process.env.USBLOADER_IMAGE;
const UNITS = process.env.USBLOADER_STOCK_UNITS;

test('real image parses: regions, hooks, boot event tables', { skip: !(IMAGE && existsSync(IMAGE)) && 'set USBLOADER_IMAGE' }, () => {
  const image = loadImage(IMAGE as string);
  assert.equal(image.target, 'xt1-552');
  assert.ok(image.regions.length >= 1);
  const spill = image.regions.find((r) => r.zeroInit);
  if (spill) assert.ok(spill.bytes.every((b) => b === 0));
  assert.ok(image.hooks.length > 0);
  assert.ok(image.hooks.every((h) => h.address % 4 === 0));
  const ev = image.init;
  assert.ok(ev.settings.records > 0 && ev.screenOn.records > 0);
  assert.ok(ev.earlyCall >= image.regions[0].address && ev.earlyCall < image.regions[0].address + image.regions[0].size);
});

test('real image: every hook old matches the decoded stock firmware', { skip: !(IMAGE && UNITS && existsSync(IMAGE) && existsSync(UNITS)) && 'set USBLOADER_IMAGE and USBLOADER_STOCK_UNITS' }, () => {
  const image = loadImage(IMAGE as string);
  const report = verifyHooks(image, { units: loadStockUnits(UNITS as string), dumps: [], notes: [] });
  assert.deepEqual(report.failures, []);
  assert.ok(report.checks.every((c) => c.stock === 'ok'));
  assert.ok(report.sections.every((s) => !s.compared || s.extraDiffs === 0));
});

const dumpWith = (changes: [number, number][]): StockBlock => {
  const base = stockCode();
  const bytes = base.bytes.slice();
  const v = new DataView(bytes.buffer);
  for (const [address, value] of changes) v.setUint32(address - base.address, value, true);
  return { ...base, name: 'dump', bytes };
};

test('hook verification: stock ok, stock mismatch fails', () => {
  const image = fixtureImage();
  assert.deepEqual(verifyHooks(image, { units: [stockCode()], dumps: [], notes: [] }).failures, []);
  const bad = dumpWith([[CODE_BASE + 0x100, 0x12345678]]);
  const r = verifyHooks(image, { units: [{ ...bad, name: 'stream-test' }], dumps: [], notes: [] });
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0], /0x00800100/);
});

test('hook verification: a running dump may differ on data words only', () => {
  const image = fixtureImage();
  const data = verifyHooks(image, { units: [stockCode()], dumps: [dumpWith([[CODE_BASE + 0x20, 9]])], notes: [] });
  assert.deepEqual(data.failures, []);
  assert.equal(data.warnings.length, 1);
  const code = verifyHooks(image, { units: [stockCode()], dumps: [dumpWith([[CODE_BASE + 0x10, 9]])], notes: [] });
  assert.equal(code.failures.length, 1);
});

test('hook verification: a word nothing covers fails', () => {
  const image = fixtureImage();
  image.hooks.push({ address: 0x00f00000, old: 1, new: 2, kind: 'word', phase: 'main', siteKind: 'code', mod: 't', symbol: 'far' });
  const r = verifyHooks(image, { units: [stockCode()], dumps: [], notes: [] });
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0], /no stock unit/);
});
