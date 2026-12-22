// The read-only 'pr3463b', 'shutter' and 'raf3607' watch sets against the simulated camera.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Memory, type CameraSession } from '../session.ts';
import type { SimCamera } from '../sim.ts';
import { XT1 } from '../xt1.ts';
import { watch, watchPlan, WATCH_SETS, type WatchSet } from '../watch.ts';
import { decodePr3463b, PR3463B_FIRMWARE as B, pr3463bLine } from '../watch-pr3463b.ts';
import { buttonState, decodeShutter, SHUTTER_FIRMWARE as S, shutterLine } from '../watch-shutter.ts';
import { decodeRaf3607, RAF3607_FIRMWARE as R } from '../watch-raf3607.ts';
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

function setup() {
  const { ctx, sim } = fixtureContext();
  const spy = new Spy(sim);
  ctx.memory = new Memory(spy);
  return { ctx, sim, spy };
}

const SETS: WatchSet[] = ['pr3463b', 'shutter', 'raf3607'];

test('read-only sets: listed, resolve without symbols, every range <= 248 bytes, MMIO 4 bytes', () => {
  const { ctx } = setup();
  for (const set of SETS) {
    assert.ok(WATCH_SETS.includes(set), set);
    const plan = watchPlan(ctx.image, set);
    assert.deepEqual(plan.missing, [], set);
    assert.ok(plan.ranges.length > 1, set);
    assert.ok(plan.ranges.some((r) => r.name === 'tick'), `${set}: tick`);
    assert.ok(plan.ranges.every((r) => r.size > 0 && r.size <= XT1.maxRead), `${set}: <= 248`);
    assert.ok(plan.ranges.filter((r) => r.address >= 0x80000000).every((r) => r.size === 4), `${set}: MMIO 4-byte reads`);
    assert.ok(plan.ranges.every((r) => r.source === 'firmware'), `${set}: firmware words only`);
  }
  const b = watchPlan(ctx.image, 'pr3463b');
  const by = (n: string) => b.ranges.find((r) => r.name === n);
  assert.deepEqual([by('callback-table')?.address, by('callback-table')?.size], [0x4175cbbc, 68]);
  assert.ok(0x4175cbbc + 12 === XT1.vtableSlot + XT1.uncachedAlias, 'word 3 is vtable[3]');
  assert.deepEqual([by('output-fields')?.address, by('output-fields')?.size], [0x4175e214, 8]);
  assert.deepEqual([by('bootstrap')?.address, by('bootstrap')?.size], [0x41edd880, 32]);
  assert.deepEqual([by('channel-ids')?.address, by('channel-ids')?.size], [0x40a7be4c, 20]);
  assert.equal(by('task-roots-core1+44')?.address, 0xfff003e8);
  const code = b.ranges.filter((r) => r.name.startsWith('code-worker-apis-'));
  assert.equal(code.reduce((s, r) => s + r.size, 0), 0x5ec);
  assert.equal(code[0].address, 0x408876d8);
  const s = watchPlan(ctx.image, 'shutter');
  assert.deepEqual(
    s.ranges.map((r) => [r.name, r.address, r.size]),
    [['gpio-port0-in', 0xfff89014, 4], ['gpio-port3-in', 0xfff890d4, 4], ['lens-mirror', 0x400a00c0, 4], ['release-readiness', 0x40b6df4c, 8], ['tick', 0xfff004c4, 4]],
  );
  assert.deepEqual(watchPlan(ctx.image, 'raf3607').ranges[0], { name: 'request-pointer', address: 0x418979c4, size: 4, source: 'firmware' });
});

test('shutter: GPIO bits decode active low (S1 bit 2, S2 bit 3, AE-L 10, Fn1 11; PLAY port 3 bit 2)', () => {
  assert.equal(buttonState(0xffffffff, 2), 'released');
  assert.equal(buttonState(0xfffffffb, 2), 'pressed');
  assert.equal(buttonState(null, 2), null);
  const ranges = (p0: number, p3 = 0xffffffff) => {
    const b = (v: number) => new Uint8Array(new Uint32Array([v]).buffer);
    return [
      { name: 'gpio-port0-in', address: S.port0, bytes: b(p0) },
      { name: 'gpio-port3-in', address: S.port3, bytes: b(p3) },
      { name: 'lens-mirror', address: S.lensMirror, bytes: b(0x16) },
      { name: 'release-readiness', address: S.readiness, bytes: new Uint8Array(new Uint32Array([2, 1]).buffer) },
    ];
  };
  const idle = decodeShutter(ranges(0x00000c0c));
  assert.equal(idle.shutter, 'idle');
  assert.deepEqual(idle.buttons, { S1: 'released', S2: 'released', 'AE-L': 'released', Fn1: 'released', PLAY: 'released', VIEW: 'released' });
  assert.equal(idle.lens_present, true);
  assert.equal(idle.ready, true);
  const half = decodeShutter(ranges(0x00000c08));
  assert.equal(half.shutter, 'half');
  assert.equal(half.buttons.S1, 'pressed');
  assert.equal(half.buttons.S2, 'released');
  const full = decodeShutter(ranges(0x00000c00));
  assert.equal(full.shutter, 'full');
  const refs = decodeShutter(ranges(0x0000000c, 0xfffffffb));
  assert.deepEqual([refs.buttons['AE-L'], refs.buttons.Fn1, refs.buttons.PLAY, refs.buttons.VIEW], ['pressed', 'pressed', 'pressed', 'released']);
  assert.equal(decodeShutter(ranges(0x00000c04)).shutter, 'S2-only');
  assert.match(shutterLine(half), /^HALF S1=DOWN S2=up AE-L=up Fn1=up PLAY=up VIEW=up \| p0=0x00000c08 p3=0xffffffff \| lens=0x00000016 ready=2\/1 ok$/);
  assert.match(shutterLine(decodeShutter([])), /^\? S1=\? /);
});

test('shutter: watch on the simulator reads only, 4-byte MMIO packets, shows a half press', async () => {
  const { ctx, sim, spy } = setup();
  sim.poke32(S.port0, 0xfffffff8 | 0x8); // S1 low, S2 high
  sim.poke32(S.lensMirror, 0x16);
  sim.poke32(S.readiness, 2);
  sim.poke32(S.readiness + 4, 1);
  const lines: string[] = [];
  const r = await watch(ctx, { set: 'shutter', intervalMs: 0, durationMs: 0, maxSamples: 2, onLine: (l) => lines.push(l) });
  assert.equal(r.samples, 2);
  assert.equal(spy.writes, 0, 'no DRAM write');
  assert.equal(sim.state.written.length, 0);
  assert.equal(sim.state.debugFlag, 0, 'debug flag restored');
  assert.ok(spy.reads.every(([, n]) => n <= XT1.maxRead));
  assert.ok(spy.reads.filter(([a]) => a >= 0x80000000).every(([, n]) => n === 4));
  assert.match(lines[0], /^#0 t=\S+ HALF S1=DOWN S2=up .* lens=0x00000016 ready=2\/1 ok$/);
  const row = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim().split('\n')[0]);
  assert.equal(row.decoded.shutter.buttons.S1, 'pressed');
});

test('pr3463b: stock values decode clean through the task tables, no write', async () => {
  const { ctx, sim, spy } = setup();
  B.callbackStock.forEach((w, i) => sim.poke32(B.callbackTable + 4 * i, w));
  sim.poke(B.callbackTable + 16, new Uint8Array(4 * 13));
  sim.poke(B.bootstrap, new Uint8Array(32));
  sim.poke32(B.kernelRoots, 0x60880);
  sim.poke32(B.kernelRoots + 4, 0xf0860);
  sim.poke(B.heapLock, new Uint8Array(8));
  B.workers.forEach(([task, core]) => sim.poke32(B.channelIds + (task - 1) * 4, core + 1));
  B.debugCallbacksStock.forEach((w, i) => sim.poke32(B.debugCallbacks + 4 * i, w));
  sim.poke32(B.heapBreak, 0xd9c000);
  sim.poke32(B.observer, B.observerGeometry);
  sim.poke32(B.observer + 4, 0x05f4cdc0);
  const tables = [0x400e1000, 0x400e2000];
  for (const core of [0, 1]) {
    sim.poke32(B.rootsBase + core * B.coreStride + B.rootsOffset, tables[core]);
    sim.poke32(B.rootsBase + core * B.coreStride + B.rootsOffset + 4, 0x80);
  }
  for (const [task, core] of B.workers) {
    const tcb = tables[core] + (task - 1) * B.tcbBytes;
    const cfg = 0x400f0000 + task * 0x40;
    sim.poke(tcb, new Uint8Array(B.tcbBytes));
    sim.poke(tcb + 0xc, new Uint8Array([B.tcbState]));
    sim.poke32(tcb + 8, cfg);
    sim.poke32(tcb + 32, core + 1);
    sim.poke(cfg, new Uint8Array(B.configBytes));
    sim.poke32(cfg + 8, B.workerEntry);
    sim.poke32(cfg + 32, task);
    sim.poke32(cfg + 36, 1);
  }
  const lines: string[] = [];
  const r = await watch(ctx, { set: 'pr3463b', intervalMs: 0, durationMs: 0, maxSamples: 1, onLine: (l) => lines.push(l) });
  assert.equal(r.samples, 1);
  assert.equal(spy.writes, 0);
  assert.equal(sim.state.written.length, 0);
  assert.equal(sim.state.debugFlag, 0);
  assert.ok(spy.reads.every(([, n]) => n <= XT1.maxRead));
  assert.ok(spy.reads.filter(([a]) => a >= 0x80000000).every(([, n]) => n === 4));
  const d = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim()).decoded.pr3463b;
  assert.equal(d.callback_stock, true);
  assert.equal(d.slot3_hooked, false);
  assert.equal(d.bootstrap_zero, true);
  assert.equal(d.kernel_roots_ok, true);
  assert.equal(d.heap_lock_idle, true);
  assert.deepEqual(d.channel_ids, [2, 2, 2, 1, 1]);
  assert.equal(d.debug_callbacks_ok, true);
  assert.equal(d.heap_break_ok, true);
  assert.equal(d.observer_ok, true);
  assert.ok(d.tasks.every((t: { ok: boolean }) => t.ok));
  assert.match(d.worker_apis_sha256, /^[0-9a-f]{64}$/);
  assert.match(lines[0], /cb stock \| .* boot zero \| roots ok \| lock idle \| chan 2,2,2,1,1 \| dbg ok \| .* tasks 5a:s12,5b:s12,5c:s12,5d:s12,5e:s12 ok/);
});

test('pr3463b: a hooked slot 3 and bad roots show up; roots into MMIO are not followed', async () => {
  const { ctx, sim, spy } = setup();
  sim.poke32(B.callbackTable + 12, XT1.stubAddress);
  sim.poke32(B.rootsBase + B.rootsOffset, 0xfff00000);
  sim.poke32(B.rootsBase + B.rootsOffset + 4, 0x80);
  const r = await watch(ctx, { set: 'pr3463b', intervalMs: 0, durationMs: 0, maxSamples: 1 });
  assert.ok(!spy.reads.some(([a, n]) => a >= 0x80000000 && n !== 4), 'no follow-up read outside DRAM');
  const d = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim()).decoded.pr3463b;
  assert.equal(d.slot3_hooked, true);
  assert.equal(d.tasks[3].tcb, null);
  assert.match(pr3463bLine(decodePr3463b([])), /^cb stock\? /);
});

test('raf3607: pointer then 200 bytes; preview run with 15 attempts in bounds', async () => {
  const { ctx, sim, spy } = setup();
  const req = 0x00300000;
  sim.poke32(R.requestState + R.requestPointer, req);
  sim.poke(req | 0x40000000, new Uint8Array(R.requestBytes));
  sim.poke32((req | 0x40000000) + 4, 15);
  sim.poke32((req | 0x40000000) + 8, 12);
  for (let i = 0; i <= 12; i++) sim.poke32((req | 0x40000000) + 0x20 + 8 * i, 0x1000 + i);
  sim.poke32((req | 0x40000000) + 0x24 + 8 * 13, 0xffffffff); // history[index+1].size = -1, as the routine leaves it
  sim.poke32((req | 0x40000000) + 0xa0, 1920);
  sim.poke32((req | 0x40000000) + 0xa4, 1280);
  const r = await watch(ctx, { set: 'raf3607', intervalMs: 0, durationMs: 0, maxSamples: 1 });
  assert.equal(spy.writes, 0);
  assert.ok(spy.reads.some(([a, n]) => a === (req | 0x40000000) && n === 200));
  const d = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim()).decoded.raf3607;
  assert.deepEqual([d.attempts, d.index, d.width, d.preview, d.in_bounds], [15, 12, 1920, true, true]);
  // An index past the history is flagged; a pointer into MMIO is never followed.
  const bad = new Uint8Array(R.requestBytes);
  new DataView(bad.buffer).setInt32(4, 15, true);
  new DataView(bad.buffer).setInt32(8, 16, true);
  assert.equal(decodeRaf3607([{ name: 'request-pointer', address: 0, bytes: new Uint8Array(4) }, { name: 'request', address: 0, bytes: bad }]).in_bounds, false);
  const { ctx: c2, sim: s2, spy: p2 } = setup();
  s2.poke32(R.requestState + R.requestPointer, 0xfff00000);
  await watch(c2, { set: 'raf3607', intervalMs: 0, durationMs: 0, maxSamples: 1 });
  assert.equal(p2.reads.length, 2, 'pointer + tick only');
});
