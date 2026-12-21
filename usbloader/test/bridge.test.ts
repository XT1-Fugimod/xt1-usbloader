// bridge-facts and bridge-test against the simulated camera.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BATTERY, BRIDGE, bridgeFacts, bridgeReadAllowed, bridgeTest, DEFAULT_BRIDGE_IMAGE, judgeTimer, loadBridgeImage,
  placement, POWER_CYCLE, relocate, REQUEST_WORDS, type BridgeContext, type BridgeReference, type BridgeResult,
} from '../bridge.ts';
import { StageLog } from '../journal.ts';
import { RelaySession } from '../relay.ts';
import { Memory, type CameraSession } from '../session.ts';
import { bridgeRamTestModel, SimCamera, type BridgeModelOptions } from '../sim.ts';
import type { StockBlock } from '../stock.ts';
import { Op, OP_SIZE, PARAM_HEADER, STUB_CODE } from '../stub.ts';
import { XT1 } from '../xt1.ts';
import { sha256, u32 } from '../util.ts';

/** card_bridge_ram_test_build.relocate(image, relocations, 0x01d40000), computed in Python. */
const PYTHON_RELOCATED_SHA256 = '7a043c82a481ba1af1110ec3c48c2a4289ffd8cab3408bb8009bb3281d278519';
const IMAGE = loadBridgeImage(DEFAULT_BRIDGE_IMAGE);
const P = placement(IMAGE);
const SECTORS = 0x01dacc00;
const CONFIG = 0x41edd800;

interface Recorded {
  op: 'read' | 'write' | 'research' | 'readConfig' | 'writeConfig';
  address?: number;
  length?: number;
  data?: Uint8Array;
}

class Spy implements CameraSession {
  readonly kind = 'spy';
  inner: CameraSession;
  ops: Recorded[] = [];
  researchThrowsAt?: number;
  researches = 0;
  constructor(inner: CameraSession) {
    this.inner = inner;
  }
  readPacket(a: number, n: number) {
    this.ops.push({ op: 'read', address: a, length: n });
    return this.inner.readPacket(a, n);
  }
  writePacket(a: number, d: Uint8Array) {
    this.ops.push({ op: 'write', address: a, length: d.length, data: d.slice() });
    return this.inner.writePacket(a, d);
  }
  async research(tag: number) {
    this.ops.push({ op: 'research' });
    if (++this.researches === this.researchThrowsAt) throw new Error('USB transfer timed out during BulkIn');
    return this.inner.research(tag);
  }
  readConfigByte(o: number) {
    this.ops.push({ op: 'readConfig', address: o });
    return this.inner.readConfigByte(o);
  }
  writeConfigByte(o: number, v: number) {
    this.ops.push({ op: 'writeConfig', address: o, length: v });
    return this.inner.writeConfigByte(o, v);
  }
  close() {
    return this.inner.close();
  }
}

function bytesOf(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 13 + seed) & 0xff;
  return out;
}

const word = (v: number): Uint8Array => new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, v >>> 24]);

interface Setup {
  sim: SimCamera;
  spy: Spy;
  ctx: BridgeContext;
  ref: BridgeReference;
  logDir: string;
}

function setup(model: Partial<BridgeModelOptions> = {}, poke?: (blocks: Map<string, StockBlock>) => void): Setup {
  const identify = new Uint8Array(512);
  const iv = new DataView(identify.buffer);
  iv.setUint16(120, SECTORS & 0xffff, true);
  iv.setUint16(122, SECTORS >>> 16, true);
  iv.setUint16(298, 1, true); // word 149: ready
  for (let w = 10; w < 20; w++) iv.setUint16(2 * w, 0x5a5a, true); // serial: never read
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
  poke?.(blocks);
  const sim = new SimCamera([...blocks.values()], bridgeRamTestModel({ entry: P.entry, ...model }));
  const spy = new Spy(sim);
  let now = 0;
  const logDir = mkdtempSync(join(tmpdir(), 'usbloader-bridge-'));
  const ctx: BridgeContext = {
    memory: new Memory(spy),
    log: new StageLog('bridge'),
    logDir,
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
      sim.poke32(BRIDGE.tick, (sim.peek32(BRIDGE.tick) + ms) >>> 0);
    },
  };
  return { sim, spy, ctx, ref, logDir };
}

const test0 = (s: Setup, extra: Partial<Parameters<typeof bridgeTest>[1]> = {}) =>
  bridgeTest(s.ctx, { yes: true, image: IMAGE, stockState: false, reference: s.ref, ...extra });

function assertClean(s: Setup): void {
  assert.equal(s.sim.peek32(XT1.vtableSlot), XT1.stockFn, 'vtable[3] restored');
  assert.equal(s.sim.state.debugFlag, 0, 'byte 247 back to 0');
}

function assertReadsSafe(s: Setup): void {
  for (const o of s.spy.ops.filter((x) => x.op === 'read')) {
    assert.ok((o.length as number) <= 248, `read of ${o.length} bytes`);
    const a = SimCamera.normalize(o.address as number);
    const end = a + (o.length as number);
    assert.ok(end <= BRIDGE.identify + 20 || a >= BRIDGE.identify + 40, `read ${a.toString(16)} touches the card serial`);
  }
}

/** Host writes stay in the image + request block, the stub scratch and vtable[3]. */
function assertWritesInside(s: Setup): void {
  const allowed: [number, number][] = [
    [P.base, P.base + BRIDGE.bufferOffset],
    [XT1.stubAddress - XT1.uncachedAlias, XT1.stubAddress - XT1.uncachedAlias + XT1.stubCapacity],
    [XT1.paramAddress - XT1.uncachedAlias, XT1.paramAddress - XT1.uncachedAlias + XT1.paramCapacity],
    [XT1.signatureAddress - XT1.uncachedAlias, XT1.signatureAddress - XT1.uncachedAlias + 8],
    [XT1.vtableSlot, XT1.vtableSlot + 4],
  ];
  for (const [a, b] of s.sim.state.written) assert.ok(allowed.some(([x, y]) => a >= x && b <= y), `write ${a.toString(16)}..${b.toString(16)}`);
  for (const o of s.spy.ops.filter((x) => x.op === 'writeConfig')) assert.equal(o.address, XT1.debugOffset);
}

interface DecodedOp {
  kind: number;
  a: number;
  b: number;
  c: number;
  imm: number;
}

/** The parameter block uploaded before each Research. */
function stubRuns(s: Setup): DecodedOp[][] {
  const runs: DecodedOp[][] = [];
  let last: Uint8Array | null = null;
  for (const o of s.spy.ops) {
    if (o.op === 'write' && o.address === XT1.paramAddress) last = o.data as Uint8Array;
    if (o.op === 'research' && last) {
      const n = u32(last, 4);
      runs.push(Array.from({ length: n }, (_, i) => {
        const off = PARAM_HEADER + i * OP_SIZE;
        const k = u32(last as Uint8Array, off);
        return { kind: k & 0xff, imm: k >>> 8, a: u32(last as Uint8Array, off + 4), b: u32(last as Uint8Array, off + 8), c: u32(last as Uint8Array, off + 12) };
      }));
    }
  }
  return runs;
}

// ── image ───────────────────────────────────────────────────────────────────

test('bridge image: reviewed bytes, relocated exactly as upstream builder.relocate', () => {
  assert.equal(IMAGE.sha256, BRIDGE.image.sha256);
  assert.equal(IMAGE.relocations.length, 35);
  const placed = relocate(IMAGE, BRIDGE.base);
  assert.equal(sha256(placed), PYTHON_RELOCATED_SHA256);
  const relocs = new Set(IMAGE.relocations);
  for (let o = 0; o < placed.length; o += 4) {
    const expected = relocs.has(o) ? (u32(IMAGE.bytes, o) + BRIDGE.base) >>> 0 : u32(IMAGE.bytes, o);
    assert.equal(u32(placed, o), expected, `word at ${o}`);
  }
  assert.equal(P.request, BRIDGE.base + 0xce0);
  assert.equal(P.buffer, BRIDGE.base + 0x1180);
  assert.equal(P.entry, BRIDGE.base + 0x20);
  assert.ok(XT1.provenRam.some((r) => r.name === 'main' && P.footprint.address >= r.address && P.footprint.address + P.footprint.size <= r.address + r.size));
  assert.throws(() => placement(IMAGE, 0x01d40000 + 0x188000 - 0x1000), /outside the proven/);
});

test('read allowlist: never the card serial (IDENTIFY words 10-19), registers by 4 bytes only', () => {
  assert.ok(bridgeReadAllowed(BRIDGE.identify, 20));
  assert.ok(!bridgeReadAllowed(BRIDGE.identify + 18, 4));
  assert.ok(!bridgeReadAllowed(BRIDGE.identify + 38, 2));
  assert.ok(!bridgeReadAllowed(BRIDGE.identify + 20 + XT1.uncachedAlias, 2));
  assert.ok(bridgeReadAllowed(BRIDGE.identify + 40, 2));
  assert.ok(bridgeReadAllowed(BRIDGE.registers.presence, 4));
  assert.ok(!bridgeReadAllowed(BRIDGE.registers.presence, 8));
  assert.ok(!bridgeReadAllowed(0xfff91000, 4), 'timer count is not on the list');
});

test('judge_timer: 16 +/-10 % ratio and a 4.0-4.4 ms delay', () => {
  const r = (stock: number, boot: number, delay: number, status = 0) => ({ status, stock_counts: stock, boot_counts: boot, delay_counts: delay }) as BridgeResult;
  assert.ok(judgeTimer(r(4500, 281, 762)).match);
  assert.ok(!judgeTimer(r(4500, 200, 762)).match, 'ratio 22.5');
  assert.ok(!judgeTimer(r(4500, 281, 740)).match, 'delay short');
  assert.ok(!judgeTimer(r(4500, 281, 830)).match, 'delay long');
  assert.ok(!judgeTimer(r(4500, 281, 762, -101)).match, 'status');
});

// ── bridge-facts ────────────────────────────────────────────────────────────

test('bridge-facts: upstream reads in order, nothing written, 247 restored', async () => {
  const s = setup();
  const r = await bridgeFacts(s.ctx, { tickSeconds: 60, reference: s.ref });
  assert.equal(r.verdict, 'all facts match');
  assert.equal((r.tick as { hz: number }).hz, 1000);
  assert.equal(s.sim.state.written.length, 0);
  assert.equal(s.sim.state.researchCount, 0);
  assertClean(s);
  assertReadsSafe(s);
  // Order: start routine, program, lock, config pointer, link, IDENTIFY words, 5 registers, tick x2.
  const reads = s.spy.ops.filter((o) => o.op === 'read').map((o) => SimCamera.normalize(o.address as number));
  const firstOf = (a: number) => reads.indexOf(a);
  const order = [BRIDGE.startRoutine.address, BRIDGE.program.address, BRIDGE.lock.address, BRIDGE.configPointer, CONFIG + BRIDGE.linkOffset - XT1.uncachedAlias, BRIDGE.identify, ...Object.values(BRIDGE.registers), BRIDGE.tick];
  const idx = order.map(firstOf);
  assert.ok(idx.every((i) => i >= 0), 'every fact read');
  assert.deepEqual([...idx].sort((a, b) => a - b), idx, 'in upstream order');
  assert.equal(reads.filter((a) => a === BRIDGE.tick).length, 2);
});

test('bridge-facts: a SHA that differs stops before any register', async () => {
  const s = setup({}, (b) => b.get('program')!.bytes[100] ^= 1);
  await assert.rejects(bridgeFacts(s.ctx, { tickSeconds: 60, reference: s.ref }), /bridge program sha256/);
  const regs = Object.values(BRIDGE.registers) as number[];
  assert.ok(!s.spy.ops.some((o) => o.op === 'read' && regs.includes(o.address as number)));
  assertClean(s);
});

test('bridge-facts: no card, foreign timer mode or a tick off 1 kHz stop', async () => {
  const noCard = setup({}, (b) => b.set('presence', { ...b.get('presence')!, bytes: word(0x7) }));
  await assert.rejects(bridgeFacts(noCard.ctx, { tickSeconds: 60, reference: noCard.ref }), /SD card present/);
  assertClean(noCard);
  const timer = setup({}, (b) => b.set('control', { ...b.get('control')!, bytes: word(0x63) }));
  await assert.rejects(bridgeFacts(timer.ctx, { tickSeconds: 60, reference: timer.ref }), /kernel timer control/);
  const tick = setup();
  const sleep = tick.ctx.sleep!;
  tick.ctx.sleep = async (ms) => {
    await sleep(ms);
    tick.sim.poke32(BRIDGE.tick, tick.sim.peek32(BRIDGE.tick) + 1500);
  };
  await assert.rejects(bridgeFacts(tick.ctx, { tickSeconds: 60, reference: tick.ref }), /kernel tick/);
  assertClean(tick);
});

// ── bridge-test ─────────────────────────────────────────────────────────────

test('bridge-test is refused without --yes-bridge-test, before any camera command', async () => {
  const s = setup();
  await assert.rejects(bridgeTest(s.ctx, { yes: false, image: IMAGE, stockState: false, reference: s.ref }), /--yes-bridge-test/);
  assert.equal(s.spy.ops.length, 0);
});

test('bridge-test (option A): checks, image, NONE + 10 TIMER + BRIDGE, tick, stock state', async () => {
  const s = setup();
  const lines: string[] = [];
  s.ctx.progress = (l) => lines.push(l);
  const r = await test0(s, { stockState: true });
  assert.match(String(r.outcome), /FM_EXR2\.BIN loaded.*option A/);
  assert.equal((r.timer as unknown[]).length, 10);
  assert.deepEqual((r.runs as { mode: string }[]).map((x) => x.mode), ['none', ...Array(10).fill('timer'), 'bridge']);
  assert.equal((r.bridge as { sectors: number }).sectors, SECTORS);
  assert.equal((r.tickAfter as { ticks: number }).ticks, 1000);
  assert.deepEqual(r.stockState, { status: '0x00000000', ok: true });
  assert.equal(r.message, POWER_CYCLE);
  assert.ok(lines.includes(POWER_CYCLE));
  assertClean(s);
  assertReadsSafe(s);
  assertWritesInside(s);

  // Every read check comes before the first write; the first write is the image.
  const firstWrite = s.spy.ops.findIndex((o) => o.op === 'write');
  const checks = s.spy.ops.slice(0, firstWrite).filter((o) => o.op === 'read').map((o) => SimCamera.normalize(o.address as number));
  for (const a of [BRIDGE.startRoutine.address, BRIDGE.program.address, BRIDGE.lock.address, XT1.vtableSlot, BRIDGE.identify, BRIDGE.handler, P.base])
    assert.ok(checks.includes(a), `${a.toString(16)} checked before writing`);
  assert.equal(s.spy.ops[firstWrite].address, P.base);

  // The image in DRAM is the relocated one.
  assert.equal(sha256(s.sim.peek(P.base, IMAGE.bytes.length)), PYTHON_RELOCATED_SHA256);

  // Stub ops: CACHE once, CALL entry(request), WRITE request.abi = 0; then stock routine(1).
  const runs = stubRuns(s);
  assert.equal(runs.length, 13);
  assert.deepEqual(runs[0].map((o) => o.kind), [Op.cache, Op.call, Op.write]);
  assert.deepEqual([runs[0][0].a, runs[0][0].b], [P.base, 0xce0]);
  for (const run of runs.slice(1, 12)) assert.deepEqual(run.map((o) => o.kind), [Op.call, Op.write]);
  for (const run of runs.slice(0, 12)) {
    const call = run.find((o) => o.kind === Op.call)!;
    const write = run.find((o) => o.kind === Op.write)!;
    assert.deepEqual([call.a, call.b], [P.entry, P.request]);
    assert.deepEqual([write.a, write.b], [P.request, 0]);
  }
  assert.deepEqual(runs[12].map((o) => [o.kind, o.a, o.b]), [[Op.call, BRIDGE.startRoutine.address, 1]]);
  const targets = runs.flat().filter((o) => o.kind === Op.call).map((o) => o.a);
  for (const t of targets) assert.ok(!(XT1.forbiddenCalls as readonly number[]).includes(t));
  assert.deepEqual([...new Set(targets)], [P.entry, BRIDGE.startRoutine.address], 'no other CALL target (no firmware cache routine)');

  // Each request: abi=1, the mode, 4000 us for TIMER, and the upstream values.
  const requests = s.spy.ops.filter((o) => o.op === 'write' && o.address === P.request && o.length === 4 * REQUEST_WORDS.length);
  assert.equal(requests.length, 12);
  const w = (o: Recorded, name: (typeof REQUEST_WORDS)[number]) => u32(o.data as Uint8Array, 4 * REQUEST_WORDS.indexOf(name));
  assert.deepEqual(requests.map((o) => w(o, 'mode')), [0, ...Array(10).fill(1), 2]);
  assert.equal(w(requests[1], 'delay_us'), 4000);
  assert.equal(w(requests[11], 'link'), CONFIG + BRIDGE.linkOffset);
  assert.equal(w(requests[11], 'buffer'), P.buffer);
  assert.equal(w(requests[11], 'lock'), 0x00903e3c);
  assert.equal(w(requests[11], 'unlock'), 0x00903e5c);
  assert.equal(w(requests[11], 'deadline_ms'), 8000);
  // A replayed Research finds abi = 0.
  assert.equal(s.sim.peek32(P.request), 0);
});

test('bridge-test (option B): no FM_EXR2.BIN is a valid, clean result', async () => {
  const s = setup({ noFile: true });
  const r = await test0(s);
  assert.match(String(r.outcome), /no FM_EXR2\.BIN.*option B/);
  assert.equal(r.stockState, 'not asked (--stock-state)');
  assert.equal(stubRuns(s).length, 12);
  assertClean(s);
});

test('bridge-test refuses when a SHA differs: nothing written, nothing run', async () => {
  const s = setup({}, (b) => b.get('lock')!.bytes[0] ^= 0xff);
  await assert.rejects(test0(s), /SATA lock sha256/);
  assert.equal(s.sim.state.written.length, 0);
  assert.equal(s.sim.state.researchCount, 0);
  assertClean(s);
});

test('bridge-test refuses a busy SATA handler, a foreign vtable[3] or no card', async () => {
  const busy = setup({}, (b) => b.set('handler', { ...b.get('handler')!, bytes: word(0x00903dc8) }));
  await assert.rejects(test0(busy), /SATA interrupt handler/);
  const empty = setup({}, (b) => {
    const id = b.get('identify')!.bytes;
    id.fill(0, 120, 124);
  });
  await assert.rejects(test0(empty), /IDENTIFY sectors/);
  for (const s of [busy, empty]) assert.equal(s.sim.state.written.length, 0);
  const hooked = setup();
  hooked.sim.poke32(XT1.vtableSlot, 0x60100000);
  await assert.rejects(test0(hooked), /vtable\[3\]/);
  assert.equal(hooked.sim.state.researchCount, 0);
});

test('bridge-test refuses an occupied region (mod data, a stub, or the journal)', async () => {
  const mod = setup();
  mod.sim.poke(P.base + 0x40, new Uint8Array([1, 2, 3, 4]));
  await assert.rejects(test0(mod), /MIXED CONTENT/);
  const stub = setup();
  stub.sim.poke32(P.base, STUB_CODE[0]);
  await assert.rejects(test0(stub), /usbloader stub/);
  const buffer = setup();
  buffer.sim.poke(P.buffer + 64 * 248, new Uint8Array([0xe1, 0xa0]));
  await assert.rejects(test0(buffer), /bridge buffer/);
  const journal = setup();
  writeFileSync(join(journal.logDir, 'journal.json'), JSON.stringify({ version: 1, imageSha256: 'x', upload: { at: '', regions: [{ address: '0x01d40000', sha256: 'y' }] } }));
  await assert.rejects(test0(journal), /journal shows a mod image/);
  for (const s of [mod, stub, buffer, journal]) {
    assert.equal(s.sim.state.written.length, 0);
    assertClean(s);
  }
});

test('bridge-test stops at the first failure, vtable and 247 restored', async () => {
  // Third TIMER call (call 4) counts too few boot counts.
  const ratio = setup({ result: (mode, call) => (call === 4 ? { boot_counts: 200 } : {}) });
  await assert.rejects(test0(ratio), /timer call 3: ratio 22\.500/);
  assert.equal(ratio.sim.state.researchCount, 4);
  assertClean(ratio);
  const delay = setup({ result: (mode) => (mode === 1 ? { delay_counts: 700 } : {}) });
  await assert.rejects(test0(delay), /timer call 1: delay 3\.733 ms/);
  assert.equal(delay.sim.state.researchCount, 2);
  assertClean(delay);
  const sectors = setup({ result: (mode) => (mode === 2 ? { sectors: 123 } : {}) });
  await assert.rejects(test0(sectors), /123 sectors/);
  assertClean(sectors);
  const status = setup({ result: (mode) => (mode === 2 ? { status: -103 } : {}) });
  await assert.rejects(test0(status), /returned -103/);
  assertClean(status);
  const crc = setup({ result: (mode) => (mode === 2 ? { loaded_crc32: 1 } : {}) });
  await assert.rejects(test0(crc), /did not load correctly/);
  assertClean(crc);
  const stale = setup({ result: (mode) => (mode === 0 ? { calls: 7 } : {}) });
  await assert.rejects(test0(stale), /not from this request/);
  assert.equal(stale.sim.state.researchCount, 1);
  assertClean(stale);
  const stock = setup({ startRoutineStatus: 0x80000001 });
  await assert.rejects(test0(stock, { stockState: true }), /no longer reaches the bridge/);
  assertClean(stock);
  for (const s of [ratio, delay, sectors, status, crc, stale, stock]) assertWritesInside(s);
});

test('a Research without answer: nothing more is sent, remove the battery', async () => {
  const s = setup();
  s.spy.researchThrowsAt = 3;
  const lines: string[] = [];
  s.ctx.progress = (l) => lines.push(l);
  const error = await test0(s).then(() => null, (e: Error & { result?: Record<string, unknown> }) => e);
  assert.ok(error);
  assert.match(error.message, new RegExp(BATTERY));
  assert.equal(error.result?.message, BATTERY);
  const at = s.spy.ops.findLastIndex((o) => o.op === 'research');
  assert.deepEqual(s.spy.ops.slice(at + 1), [], 'no command after the lost Research');
  assert.ok(!lines.includes(POWER_CYCLE));
});

test('relay: the page opens its session with the transfer timeout asked for', async () => {
  const port = 20000 + Math.floor(Math.random() * 2000);
  const relay = new RelaySession(port, { transferTimeoutMs: 20000 });
  await relay.listen();
  const base = `http://127.0.0.1:${port}`;
  const module = await (await fetch(base + '/relay.mjs')).text();
  assert.ok(module.includes("Number('20000')"));
  assert.ok(!module.includes('__RELAY_TRANSFER_TIMEOUT_MS__'));
  const closing = relay.close();
  const op = (await (await fetch(base + '/next')).json()) as { id: number };
  await fetch(`${base}/result/${op.id}`, { method: 'POST', body: '{"ok":true}', headers: { 'x-usbloader-kind': 'json' } });
  await closing;
});
