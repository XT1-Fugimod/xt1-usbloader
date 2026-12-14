// The stages against the simulated camera.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hooks, init, ping, probe, unhook, upload, verify, type Context } from '../stages.ts';
import { Memory, runStub, type CameraSession } from '../session.ts';
import { DEFAULT_LAYOUT, Op } from '../stub.ts';
import type { SimCamera } from '../sim.ts';
import { XT1 } from '../xt1.ts';
import { CODE_BASE, fixtureContext, MAIN, nextRun, SPILL } from './fixture.ts';

/** Wraps a session to watch or perturb what the stages send. */
class Spy implements CameraSession {
  readonly kind = 'spy';
  inner: CameraSession;
  maxRead = 0;
  maxWrite = 0;
  beforeResearch?: () => void;
  researchThrows = false;
  dropWriteAt?: number;
  constructor(inner: CameraSession) {
    this.inner = inner;
  }
  readPacket(a: number, n: number) {
    this.maxRead = Math.max(this.maxRead, n);
    return this.inner.readPacket(a, n);
  }
  async writePacket(a: number, d: Uint8Array) {
    this.maxWrite = Math.max(this.maxWrite, d.length);
    if (a === this.dropWriteAt) return;
    return this.inner.writePacket(a, d);
  }
  async research(tag: number) {
    this.beforeResearch?.();
    if (this.researchThrows) throw new Error('USB transfer timed out during BulkIn');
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

function withSpy(ctx: Context, sim: SimCamera, stage: string): { ctx: Context; spy: Spy } {
  const spy = new Spy(sim);
  return { ctx: { ...nextRun(ctx, sim, stage), memory: new Memory(spy) }, spy };
}

const words = (sim: SimCamera, ctx: Context) => ctx.image.hooks.map((h) => sim.peek32(h.address));
const olds = (ctx: Context) => ctx.image.hooks.map((h) => h.old);
const news = (ctx: Context) => ctx.image.hooks.map((h) => h.new);

/** Upload then every init: hooks refuse to run before the inits (warm load). */
async function uploadAndInit(ctx: Context, sim: SimCamera): Promise<void> {
  await upload(nextRun(ctx, sim, 'upload'), { skipSpill: false });
  await init(nextRun(ctx, sim, 'init'), { events: ['settings', 'screenon', 'background'], fullVerify: false });
}

function assertCameraClean(sim: SimCamera): void {
  assert.equal(sim.peek32(XT1.vtableSlot), XT1.stockFn, 'vtable[3] restored');
  assert.equal(sim.state.debugFlag, 0, 'debug flag restored');
  assert.equal(sim.state.irqMasked, false, 'IRQ mask restored');
}

test('full sequence: probe, upload, ping, init, hooks, verify, unhook', async () => {
  const { ctx, sim } = fixtureContext();
  const { ctx: c1, spy } = withSpy(ctx, sim, 'probe');
  const p = await probe(c1, { stride: 1, hooks: true });
  assert.deepEqual((p.hooks as { old: number }).old, ctx.image.hooks.length);
  assert.equal(sim.state.written.length, 0, 'probe writes nothing');
  assertCameraClean(sim);

  const { ctx: c2, spy: s2 } = withSpy(ctx, sim, 'upload');
  await upload(c2, { skipSpill: false });
  assert.deepEqual(sim.peek(MAIN, ctx.image.regions[0].size), ctx.image.regions[0].bytes);
  assert.ok(sim.peek(SPILL, 0x800).every((b) => b === 0));
  assert.equal(sim.state.researchCount, 0, 'upload executes nothing');
  assertCameraClean(sim);

  await ping(nextRun(ctx, sim, 'ping'));
  await init(nextRun(ctx, sim, 'init'), { events: ['settings', 'screenon', 'background'], fullVerify: true });
  assert.deepEqual(
    sim.state.calls.map((c) => c.fn),
    [ctx.image.init.earlyCall, ctx.image.init.runBootRange, ctx.image.init.runBootRange].map((a) => '0x' + a.toString(16).padStart(8, '0')),
  );
  assert.equal(sim.peek32(ctx.image.init.bootScreenOnDone), 1);
  assert.equal(sim.peek32(ctx.image.init.initsLateState), 2);
  assert.deepEqual(words(sim, ctx), olds(ctx), 'init installs no hook');
  assertCameraClean(sim);

  await hooks(nextRun(ctx, sim, 'hooks'), { phases: ['startup', 'main', 'overlays'], dryRun: false, mode: 'stub' });
  assert.deepEqual(words(sim, ctx), news(ctx));
  assertCameraClean(sim);
  await verify(nextRun(ctx, sim, 'verify'), { uncached: true });
  await unhook(nextRun(ctx, sim, 'unhook'), { phases: ['startup', 'main', 'overlays'] });
  assert.deepEqual(words(sim, ctx), olds(ctx));
  assertCameraClean(sim);

  assert.ok(spy.maxRead <= 248 && s2.maxRead <= 248, 'reads stay within 248 bytes');
  assert.ok(s2.maxWrite <= 256);
  // Every host write landed in the image, the scratch, the vtable slot.
  const allowed = [
    [MAIN, MAIN + 0x2000],
    [SPILL, SPILL + 0x800],
    [XT1.stubAddress - XT1.uncachedAlias, XT1.stubAddress - XT1.uncachedAlias + XT1.stubCapacity],
    [XT1.paramAddress - XT1.uncachedAlias, XT1.paramAddress - XT1.uncachedAlias + XT1.paramCapacity],
    [XT1.signatureAddress - XT1.uncachedAlias, XT1.signatureAddress - XT1.uncachedAlias + 8],
    [XT1.vtableSlot, XT1.vtableSlot + 4],
  ];
  for (const [a, b] of sim.state.written) assert.ok(allowed.some(([x, y]) => a >= x && b <= y), `write ${a.toString(16)}..${b.toString(16)}`);
});

test('dry run reads and writes nothing', async () => {
  const { ctx, sim } = fixtureContext();
  await upload(nextRun(ctx, sim, 'upload'), { skipSpill: false });
  const before = sim.state.written.length;
  const r = await hooks(nextRun(ctx, sim, 'hooks'), { phases: ['startup'], dryRun: true, mode: 'stub' });
  assert.equal(r.toWrite, 2);
  assert.equal(sim.state.written.length, before);
  assert.equal(sim.state.researchCount, 0);
});

test('stages are gated: init and hooks need a verified upload, init keeps boot order', async () => {
  const { ctx, sim } = fixtureContext();
  await assert.rejects(init(nextRun(ctx, sim, 'init'), { events: ['settings'], fullVerify: false }), /run upload first/);
  await assert.rejects(hooks(nextRun(ctx, sim, 'hooks'), { phases: ['main'], dryRun: false, mode: 'stub' }), /run upload first/);
  await upload(nextRun(ctx, sim, 'upload'), { skipSpill: false });
  await assert.rejects(init(nextRun(ctx, sim, 'init'), { events: ['background'], fullVerify: false }), /needs settings, screenon first/);
  sim.batteryPull();
  await assert.rejects(init(nextRun(ctx, sim, 'init'), { events: ['settings'], fullVerify: false }), /no longer holds the image/);
  assertCameraClean(sim);
});

test('hooks refuse to write before every init ran (warm load order)', async () => {
  const { ctx, sim } = fixtureContext();
  await upload(nextRun(ctx, sim, 'upload'), { skipSpill: false });
  await init(nextRun(ctx, sim, 'init'), { events: ['settings', 'screenon'], fullVerify: false });
  await assert.rejects(hooks(nextRun(ctx, sim, 'hooks'), { phases: ['startup'], dryRun: false, mode: 'stub' }), /run init background before hooks/);
  assert.deepEqual(words(sim, ctx), olds(ctx));
  assertCameraClean(sim);
});

test('a word holding neither old nor new aborts before anything is written', async () => {
  const { ctx, sim } = fixtureContext();
  await uploadAndInit(ctx, sim);
  const researched = sim.state.researchCount;
  sim.poke32(ctx.image.hooks[2].address, 0xdeadbeef);
  await assert.rejects(hooks(nextRun(ctx, sim, 'hooks'), { phases: ['startup', 'main', 'overlays'], dryRun: false, mode: 'stub' }), /neither old nor new/);
  assert.equal(sim.state.researchCount, researched, 'nothing executed');
  assert.equal(sim.peek32(ctx.image.hooks[0].address), ctx.image.hooks[0].old);
  await assert.rejects(upload(nextRun(ctx, sim, 'upload'), { skipSpill: false }).then(() => unhook(nextRun(ctx, sim, 'unhook'), { phases: ['main'] })), /neither old nor new/);
});

test('a word that changes after the host check: the stub CHECK refuses, nothing written', async () => {
  const { ctx, sim } = fixtureContext();
  await uploadAndInit(ctx, sim);
  const { ctx: c, spy } = withSpy(ctx, sim, 'hooks');
  const victim = ctx.image.hooks[1];
  spy.beforeResearch = () => sim.poke32(victim.address, 0x77);
  await assert.rejects(hooks(c, { phases: ['startup'], dryRun: false, mode: 'stub' }), /CHECK mismatch/);
  assert.equal(sim.peek32(ctx.image.hooks[0].address), ctx.image.hooks[0].old, 'first word untouched');
  assertCameraClean(sim);
});

test('vtable[3] is restored when Research fails (frozen camera)', async () => {
  const { ctx, sim } = fixtureContext();
  await upload(nextRun(ctx, sim, 'upload'), { skipSpill: false });
  const { ctx: c, spy } = withSpy(ctx, sim, 'init');
  spy.researchThrows = true;
  await assert.rejects(init(c, { events: ['settings'], fullVerify: false }), /timed out/);
  assertCameraClean(sim);
});

test('runStub refuses a non-stock vtable slot and NAND routines', async () => {
  const { ctx, sim } = fixtureContext();
  await sim.writeConfigByte(XT1.debugOffset, 1);
  const m = new Memory(sim);
  m.allow({ address: XT1.stubAddress, size: XT1.stubCapacity, why: 's' });
  m.allow({ address: XT1.paramAddress, size: XT1.paramCapacity, why: 'p' });
  m.allow({ address: XT1.signatureAddress, size: 8, why: 'g' });
  m.allow({ address: XT1.vtableSlot, size: 4, why: 'v' });
  await assert.rejects(runStub(m, DEFAULT_LAYOUT, [{ kind: Op.call, a: 0x008f6034, b: 0, c: 0, note: '' }], ctx.log.trace), /NAND/);
  sim.poke32(XT1.vtableSlot, 0x12345678);
  await assert.rejects(runStub(m, DEFAULT_LAYOUT, [], ctx.log.trace), /not stock/);
  assert.equal(sim.peek32(XT1.vtableSlot), 0x12345678, 'never published');
  assert.equal(sim.state.researchCount, 0);
});

test('Memory refuses writes outside the declared ranges', async () => {
  const { sim } = fixtureContext();
  await sim.writeConfigByte(XT1.debugOffset, 1);
  const m = new Memory(sim);
  await assert.rejects(m.write32(CODE_BASE, 0), /outside every allowed range/);
  m.allow({ address: MAIN, size: 0x100, why: 't' });
  await assert.rejects(m.write(MAIN + 0xfc, new Uint8Array(8)), /outside/);
  await m.write(MAIN, new Uint8Array(0x100));
});

test('debug-write mode: a write that does not take rolls back the earlier words', async () => {
  const { ctx, sim } = fixtureContext();
  await uploadAndInit(ctx, sim);
  const { ctx: c, spy } = withSpy(ctx, sim, 'hooks');
  spy.dropWriteAt = ctx.image.hooks[2].address;
  await assert.rejects(hooks(c, { phases: ['startup', 'main', 'overlays'], dryRun: false, mode: 'debug-write' }), /reads 0x/);
  assert.deepEqual(words(sim, ctx), olds(ctx));
  assertCameraClean(sim);
});

test('upload refuses while hooks are live', async () => {
  const { ctx, sim } = fixtureContext();
  await uploadAndInit(ctx, sim);
  await hooks(nextRun(ctx, sim, 'hooks'), { phases: ['main'], dryRun: false, mode: 'stub' });
  await assert.rejects(upload(nextRun(ctx, sim, 'upload'), { skipSpill: false }), /run unhook first/);
});
