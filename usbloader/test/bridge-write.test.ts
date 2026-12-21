// bridge-write against the simulated camera and card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BRIDGE, type BridgeContext, type BridgeReference } from '../bridge.ts';
import { bridgeWrite, DEFAULT_WRITE_IMAGE, loadWriteImage, WRITE, writePlacement, WriteMode, WRITE_REQUEST_WORDS, WRITE_RESULT_WORDS } from '../bridge-write.ts';
import { StageLog } from '../journal.ts';
import { Memory, type CameraSession } from '../session.ts';
import { bridgeWriteModel, cardWithMbr, SimCamera } from '../sim.ts';
import type { StockBlock } from '../stock.ts';
import { XT1 } from '../xt1.ts';
import { sha256 } from '../util.ts';

const IMAGE = loadWriteImage(DEFAULT_WRITE_IMAGE);
const P = writePlacement(IMAGE);
const SECTORS = 0x01dacc00;
const CONFIG = 0x41edd800;
const FIRST = 8192;

function bytesOf(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 13 + seed) & 0xff;
  return out;
}
const word = (v: number): Uint8Array => new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, v >>> 24]);

/** Records the modes the host asked for. */
class Spy implements CameraSession {
  readonly kind = 'spy';
  inner: SimCamera;
  modes: number[] = [];
  constructor(inner: SimCamera) {
    this.inner = inner;
  }
  readPacket(a: number, n: number) {
    return this.inner.readPacket(a, n);
  }
  writePacket(a: number, d: Uint8Array) {
    return this.inner.writePacket(a, d);
  }
  async research(tag: number) {
    const abi = this.inner.peek32(P.request);
    if (abi === WRITE.abi) this.modes.push(this.inner.peek32(P.request + 4 * WRITE_REQUEST_WORDS.indexOf('mode')));
    return this.inner.research(tag);
  }
  readConfigByte(o: number) {
    return this.inner.readConfigByte(o);
  }
  writeConfigByte(o: number, v: number) {
    return this.inner.writeConfigByte(o, v);
  }
  close() {
    return this.inner.close();
  }
}

function setup(card: Map<number, Uint8Array>, failAfterPattern?: number) {
  const identify = new Uint8Array(512);
  const iv = new DataView(identify.buffer);
  iv.setUint16(120, SECTORS & 0xffff, true);
  iv.setUint16(122, SECTORS >>> 16, true);
  iv.setUint16(298, 1, true);
  const blocks = new Map<string, StockBlock>();
  const add = (name: string, address: number, bytes: Uint8Array) => blocks.set(name, { name, file: 'test', address, size: bytes.length, bytes });
  add('start', BRIDGE.startRoutine.address, bytesOf(BRIDGE.startRoutine.size, 1));
  add('program', BRIDGE.program.address, bytesOf(BRIDGE.program.size, 2));
  add('lock', BRIDGE.lock.address, bytesOf(BRIDGE.lock.size, 3));
  add('config', BRIDGE.configPointer, word(CONFIG));
  add('link', (CONFIG + BRIDGE.linkOffset) - XT1.uncachedAlias, bytesOf(BRIDGE.linkSize, 4));
  add('identify', BRIDGE.identify, identify);
  add('handler', BRIDGE.handler, word(0));
  add('divider', BRIDGE.registers.divider, word(0));
  add('reset', BRIDGE.registers.reset, word(0xd200));
  add('presence', BRIDGE.registers.presence, word(0x5));
  add('reload', BRIDGE.registers.timerReload, word(0x30));
  add('control', BRIDGE.registers.timerControl, word(0x23));
  add('tick', BRIDGE.tick, word(0x00100000));
  const ref: BridgeReference = {
    startRoutine: sha256(blocks.get('start')!.bytes),
    program: sha256(blocks.get('program')!.bytes),
    lock: sha256(blocks.get('lock')!.bytes),
    link: sha256(blocks.get('link')!.bytes),
    configValue: CONFIG,
  };
  const sim = new SimCamera([...blocks.values()], bridgeWriteModel({ entry: P.entry, card, failAfterPattern }));
  const spy = new Spy(sim);
  let now = 0;
  const ctx: BridgeContext = {
    memory: new Memory(spy),
    log: new StageLog('bridge-write'),
    logDir: mkdtempSync(join(tmpdir(), 'usbloader-bridge-write-')),
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
      sim.poke32(BRIDGE.tick, (sim.peek32(BRIDGE.tick) + ms) >>> 0);
    },
  };
  return { sim, spy, ctx, ref };
}

function cardWithGap(): { card: Map<number, Uint8Array>; original: Uint8Array } {
  const card = cardWithMbr(FIRST, SECTORS);
  const original = bytesOf(512, 9);
  card.set(FIRST - 1, original.slice());
  card.set(FIRST, bytesOf(512, 10));
  return { card, original };
}

function assertClean(s: ReturnType<typeof setup>): void {
  assert.equal(s.sim.peek32(XT1.vtableSlot), XT1.stockFn, 'vtable[3] restored');
  assert.equal(s.sim.state.debugFlag, 0, 'byte 247 back to 0');
}

test('the write test fits in the proven main RAM and is relocatable', () => {
  assert.equal(IMAGE.entry, 32);
  assert.ok(IMAGE.relocations.length > 0);
  assert.ok(P.footprint.address + P.footprint.size <= 0x01d40000 + 0x188000);
  assert.equal(P.buffer % 32, 0);
});

test('without --yes-sd-write only NONE and READ run, and the card is untouched', async () => {
  const { card, original } = cardWithGap();
  const before = new Map([...card].map(([k, v]) => [k, v.slice()]));
  const s = setup(card);
  const r = await bridgeWrite(s.ctx, { yes: true, write: false, image: IMAGE, stockState: false, reference: s.ref });
  assert.deepEqual(s.spy.modes, [WriteMode.none, WriteMode.read]);
  assert.deepEqual(card, before);
  assert.equal((r.layout as { target: number }).target, FIRST - 1);
  assert.equal((r.original as { sha256: string }).sha256, sha256(original));
  assertClean(s);
});

test('with --yes-sd-write the gap sector is written, read back and restored', async () => {
  const { card, original } = cardWithGap();
  const partition = card.get(FIRST)!.slice();
  const s = setup(card);
  const r = await bridgeWrite(s.ctx, { yes: true, write: true, image: IMAGE, stockState: false, reference: s.ref });
  assert.deepEqual(s.spy.modes, [WriteMode.none, WriteMode.read, WriteMode.write, WriteMode.read]);
  assert.deepEqual(card.get(FIRST - 1), original);
  assert.deepEqual(card.get(FIRST), partition, 'the partition is never written');
  assert.match(String(r.outcome), /written and read back/);
  assert.equal((r.after as { sameAsBefore: boolean }).sameAsBefore, true);
  assertClean(s);
});

test('a WRITE that stops after the pattern is followed by RESTORE', async () => {
  const { card, original } = cardWithGap();
  const s = setup(card, -103);
  await assert.rejects(
    bridgeWrite(s.ctx, { yes: true, write: true, image: IMAGE, stockState: false, reference: s.ref }),
    /WRITE returned -103 \(deadline\) at pattern; original restored/,
  );
  assert.deepEqual(s.spy.modes, [WriteMode.none, WriteMode.read, WriteMode.write, WriteMode.restore, WriteMode.read]);
  assert.deepEqual(card.get(FIRST - 1), original);
  assertClean(s);
});

test('a GPT card is refused before any write', async () => {
  const card = cardWithMbr(1, SECTORS);
  card.get(0)![446 + 4] = 0xee;
  const s = setup(card);
  await assert.rejects(
    bridgeWrite(s.ctx, { yes: true, write: true, image: IMAGE, stockState: false, reference: s.ref }),
    /READ returned -111/,
  );
  assert.deepEqual(s.spy.modes, [WriteMode.none, WriteMode.read]);
});

test('refused without --yes-bridge-test', async () => {
  const s = setup(cardWithGap().card);
  await assert.rejects(bridgeWrite(s.ctx, { yes: false, write: true, image: IMAGE, stockState: false, reference: s.ref }), /--yes-bridge-test/);
  assert.deepEqual(s.spy.modes, []);
});

test('struct request in write_test.c has the host word order', () => {
  const source = readFileSync(join(dirname(DEFAULT_WRITE_IMAGE), 'write_test.c'), 'utf8');
  const body = /struct request \{([\s\S]*?)\n\};/.exec(source)?.[1] ?? '';
  const fields = [...body.matchAll(/^\s*(u?int(?:16|32)_t)\s+(\w+)(\[\d+\])?;/gm)].map((m) => ({ type: m[1], name: m[2], array: m[3] }));
  const words = fields.filter((f) => !f.array);
  assert.deepEqual(words.map((f) => f.name), [...WRITE_REQUEST_WORDS, ...WRITE_RESULT_WORDS, 'stack', 'begin_tick']);
  assert.ok(words.every((f) => f.type.endsWith('32_t')), 'every word is 32-bit');
  assert.deepEqual(fields.filter((f) => f.array).map((f) => `${f.type} ${f.name}${f.array}`), ['uint16_t identify[256]']);
  for (const [name, value] of [['REQUEST_ABI', WRITE.abi], ['WRITE_KEY', WRITE.key]] as const)
    assert.equal(Number(new RegExp(`#define ${name} (0x[0-9a-f]+)u`).exec(source)?.[1]), value, name);
  assert.equal(Number(/#define BUFFER_BYTES (\d+)u/.exec(source)?.[1]) <= WRITE.bufferBytes, true);
});

test('a second run recognises the earlier image even though its .bss changed', async () => {
  const { card } = cardWithGap();
  const s = setup(card);
  await bridgeWrite(s.ctx, { yes: true, write: false, image: IMAGE, stockState: false, reference: s.ref });
  const m = IMAGE.mutable!;
  s.sim.poke32(P.base + m.offset, P.request); // what `active` holds after a real run
  const r = await bridgeWrite(s.ctx, { yes: true, write: false, image: IMAGE, stockState: false, reference: s.ref });
  assert.match(String((r.region as { head: string }).head), /image from an earlier run/);
  s.sim.poke32(P.base + 100, 0x12345678); // code changed: refused
  await assert.rejects(bridgeWrite(s.ctx, { yes: true, write: false, image: IMAGE, stockState: false, reference: s.ref }), /refusing/);
});
