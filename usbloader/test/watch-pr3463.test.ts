// The read-only 'pr3463' watch set against the simulated camera, posed as a stock X-T1 in idle REC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Memory, type CameraSession } from '../session.ts';
import type { SimCamera } from '../sim.ts';
import { XT1 } from '../xt1.ts';
import { watch, watchPlan, WATCH_SETS } from '../watch.ts';
import { decodePr3463, dramPointer, PR3463_FIRMWARE as F, pr3463Line, type Pr3463Bytes } from '../watch-pr3463.ts';
import { fixtureContext } from './fixture.ts';

class Spy implements CameraSession {
  readonly kind = 'spy';
  reads: [number, number][] = [];
  writes = 0;
  readonly inner: SimCamera;
  constructor(inner: SimCamera) {
    this.inner = inner;
  }
  readPacket(a: number, n: number) {
    this.reads.push([a >>> 0, n]);
    return this.inner.readPacket(a, n);
  }
  async writePacket(a: number, d: Uint8Array) {
    this.writes++;
    return this.inner.writePacket(a, d);
  }
  research(tag: number) {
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

const OWNER = 2; // both created on core 1 in this pose
const K = OWNER - 1;
const control = (id: number) => F.semControl[K] + (id - 1) * 16;
const config = (id: number) => F.semConfig[K] + (id - 1) * 16;

/** Stock idle REC as derived offline (see watch-pr3463.ts). */
function stock(sim: SimCamera) {
  for (const [i, s] of F.semaphores.entries()) {
    sim.poke32(F.semaphoreOwners + (s.id - 1) * 4, OWNER);
    sim.poke32(control(s.id), control(s.id));
    sim.poke32(control(s.id) + 4, control(s.id));
    sim.poke32(control(s.id) + 8, config(s.id));
    sim.poke32(control(s.id) + 12, s.count);
    [0, s.count, s.count, 1].forEach((v, j) => sim.poke32(config(s.id) + 4 * j, v));
    void i;
  }
  for (const v of F.kernelViews) {
    const roots = v.base + K * F.coreStride + F.rootsOffset;
    [0x400e0000, 0x80, F.semControl[K], 0x100].forEach((w, j) => sim.poke32(roots + 4 * j, w));
  }
  // Unwritten simulated DRAM reads 0xff (EXR II power-on fill): clear what stock code clears.
  sim.poke(F.workerSlots, new Uint8Array(F.workerSlotCount * F.workerSlotBytes));
  sim.poke(F.displayBank, new Uint8Array(2 * F.displayInstanceBytes));
  sim.poke(F.uiBlock, new Uint8Array(F.uiBlockBytes));
  [[0x5a, 1], [0x5b, 1], [0x5c, 1], [0x5d, 0], [0x5e, 0]].forEach(([task, core], i) => {
    sim.poke32(F.workerSlots + i * F.workerSlotBytes, task);
    sim.poke32(F.workerSlots + i * F.workerSlotBytes + 4, core);
  });
  sim.poke32(F.uiBlock, 3);
  sim.poke32(F.uiBlock + 0x0c, 0);
  sim.poke32(F.systemMode, 1);
  sim.poke32(F.movdc + F.movdcState, 4);
  sim.poke32(F.movdc + F.movdcNext, 0x4a000000);
  sim.poke(F.displayBank + F.displayInstanceBytes + F.displayOpen, new Uint8Array([1]));
  sim.poke32(F.displayBank + F.displayInstanceBytes + F.displayIrq, 0x40d01234);
  sim.poke32(F.avLcd + F.lcd, 0);
  sim.poke32(F.avLcd + F.av, 0);
}

function setup() {
  const { ctx, sim } = fixtureContext();
  const spy = new Spy(sim);
  ctx.memory = new Memory(spy);
  stock(sim);
  return { ctx, sim, spy };
}

test('watch pr3463: set is listed; plan reads the PR words, <= 248 bytes, 4-byte reads in 0xfff00xxx', () => {
  assert.ok(WATCH_SETS.includes('pr3463'));
  const { ctx } = setup();
  const plan = watchPlan(ctx.image, 'pr3463');
  const by = (n: string) => plan.ranges.find((r) => r.name === n);
  assert.deepEqual(plan.missing, []);
  assert.ok(plan.ranges.every((r) => r.size > 0 && r.size <= XT1.maxRead));
  assert.ok(plan.ranges.filter((r) => r.address >= 0x80000000).every((r) => r.size === 4), 'MMIO block: 4-byte reads');
  assert.deepEqual([by('sem-owners')?.address, by('sem-owners')?.size], [0x40c5f654, 8]);
  assert.equal(by('roots-k0-core0+44')?.address, 0xfff00364);
  assert.equal(by('roots-k0-core1+4c')?.address, 0xfff003f0);
  assert.equal(by('roots-k1-core0+4c')?.address, 0xfff0096c);
  assert.deepEqual([by('sem-control-k0')?.address, by('sem-control-k1')?.address], [0x40059670, 0x400e9650]);
  assert.deepEqual([by('sem-config-k0')?.address, by('sem-config-k1')?.address], [0x4005c730, 0x400ec710]);
  assert.deepEqual([by('worker-slots')?.address, by('worker-slots')?.size], [0x40b6cc30, 100]);
  const ui = by('ui-block');
  assert.ok(ui && ui.address <= 0x40c46a98 && ui.address + ui.size >= 0x40c46ab1, 'pending mode and input flag');
  const movdc = by('movdc');
  assert.ok(movdc && movdc.address <= 0x416562ec && movdc.address + movdc.size >= 0x416562f4, 'both movdc candidates');
  const bank = by('display-bank');
  assert.ok(bank && bank.address <= 0x40c62f68 && bank.address + bank.size >= 0x40c62fa9, 'lcd_irq and lcd_init');
  const avLcd = by('av-lcd');
  assert.ok(avLcd && avLcd.address <= 0x40bec1b8 && avLcd.address + avLcd.size >= 0x40bec1d8, 'lcd and av words');
});

test('watch pr3463: stock idle REC decodes clean, no DRAM write, debug flag restored', async () => {
  const { ctx, sim, spy } = setup();
  const lines: string[] = [];
  const r = await watch(ctx, { set: 'pr3463', intervalMs: 0, durationMs: 0, maxSamples: 2, onLine: (l) => lines.push(l) });
  assert.equal(r.samples, 2);
  assert.ok(spy.reads.every(([, n]) => n <= XT1.maxRead), 'every packet <= 248 bytes');
  assert.ok(spy.reads.filter(([a]) => a >= 0x80000000).every(([, n]) => n === 4), 'MMIO block read 4 bytes at a time');
  assert.equal(spy.writes, 0, 'no DRAM write');
  assert.equal(sim.state.written.length, 0);
  assert.equal(sim.state.debugFlag, 0, 'debug flag restored');
  assert.ok(spy.reads.some(([a, n]) => a === control(0xb3) && n === 16), 'live control block through the roots');
  assert.ok(spy.reads.some(([a, n]) => a === config(0xb4) && n === 16), 'live config through the control block');
  const row = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim().split('\n')[1]);
  const d = row.decoded.pr3463;
  for (const [i, s] of d.semaphores.entries()) {
    assert.equal(s.owner, OWNER);
    assert.equal(s.available, F.semaphores[i].count);
    assert.equal(s.queue_empty, true);
    assert.equal(s.config_ok, true);
    assert.equal(s.derived_matches_static, true);
    assert.equal(s.balanced, true);
  }
  assert.deepEqual(d.slots.map((s: { task: string; core: number }) => [s.task, s.core]), [
    ['0x0000005a', 1], ['0x0000005b', 1], ['0x0000005c', 1], ['0x0000005d', 0], ['0x0000005e', 0],
  ]);
  assert.equal(d.ui_mode, 3);
  assert.equal(d.pending_mode, 0);
  assert.equal(d.movdc_state_16562ec, 4);
  assert.equal(d.lcd_init_c62fa8, 1);
  assert.equal(d.lcd_irq_c62f68, '0x40d01234');
  assert.equal(d.idle_rec, true);
  assert.match(lines[0], /sem 0xb3:own2 avail=2\/2 cfg=0,2,2,1 q-empty tbl-ok 0xb4:own2 avail=3\/3 cfg=0,3,3,1 q-empty tbl-ok \| slots 5a\/c1,5b\/c1,5c\/c1,5d\/c0,5e\/c0 \| ui=3 pend=0 sys=1 \| movdc ec=4 f0=0x4a000000 \| lcd_init=1 lcd_irq=0x40d01234 lcd=0 av=0 \| IDLE-REC ok/);
});

test('watch pr3463: a busy slot, a waiter and a pending mode show up; bad roots are not followed', async () => {
  const { ctx, sim, spy } = setup();
  // Core 1 job outstanding but the semaphore still full: unbalanced.
  sim.poke32(F.workerSlots + 12, 1);
  // A waiter on 0xb3.
  sim.poke32(control(0xb3), 0x40d00000);
  sim.poke32(F.uiBlock + 0x0c, 0xe);
  // 0xb4's owner points at a core whose roots lead into MMIO: never followed.
  sim.poke32(F.semaphoreOwners + (0xb4 - 1) * 4, 1);
  sim.poke32(F.kernelViews[0].base + F.rootsOffset + 8, 0xfff00000);
  sim.poke32(F.kernelViews[0].base + F.rootsOffset + 12, 0x100);
  const lines: string[] = [];
  const r = await watch(ctx, { set: 'pr3463', intervalMs: 0, durationMs: 0, maxSamples: 1, onLine: (l) => lines.push(l) });
  assert.equal(r.samples, 1);
  assert.ok(!spy.reads.some(([a, n]) => a >= 0x80000000 && n !== 4), 'no follow-up read outside DRAM');
  const d = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim()).decoded.pr3463;
  assert.equal(d.semaphores[0].queue_empty, false);
  assert.equal(d.semaphores[1].live_control, null);
  assert.equal(d.semaphores[1].balanced, false);
  assert.equal(d.pending_mode, 0xe);
  assert.match(lines[0], /0xb3:own2 .*Q-WAIT/);
  assert.match(lines[0], /0xb4:own1 .*UNBALANCED/);
  assert.match(lines[0], /pend=14/);
});

test('watch pr3463: dramPointer keeps derived pointers inside DRAM; empty input decodes to unknowns', () => {
  assert.equal(dramPointer(0x00059670, 16), 0x40059670);
  assert.equal(dramPointer(0x40059670, 16), 0x40059670);
  assert.equal(dramPointer(0xfff00364, 4), null);
  assert.equal(dramPointer(0x80000000, 4), null);
  assert.equal(dramPointer(0, 4), null);
  assert.equal(dramPointer(0x40059672, 4), null);
  assert.equal(dramPointer(0x3ffffffc, 16), null);
  const d = decodePr3463([] as Pr3463Bytes[]);
  assert.equal(d.idle_rec, null);
  assert.match(pr3463Line(d), /slots \? \| ui=\? .* \| \?$/);
});
