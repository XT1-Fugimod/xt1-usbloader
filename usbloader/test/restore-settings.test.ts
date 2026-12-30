// restore-settings against a simulated camera with two settings journals. Synthetic
// data only: no firmware bytes, no real settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StageLog } from '../journal.ts';
import {
  BLOCK, BODY_END, checkBytes, JOURNAL, PAGE, readStub, RECORD, RestoreError, runCommand, saveStub, seqOf, type CodeCheck, type Kind,
} from '../restore-settings.ts';
import type { CameraSession } from '../session.ts';
import { XT1 } from '../xt1.ts';
import { le32, sha256, u32 } from '../util.ts';

const BUFFER = 0x41d40000;
const HANDLES: Record<Kind, number> = { custom: 0x03010000, main: 0x03010100 };
const CODE_BYTES = Uint8Array.from({ length: 64 }, (_, i) => i * 3);
const CODE: CodeCheck[] = [[0x00880000, 64, sha256(CODE_BYTES)]];

/** A settings record. The bytes the save routine copies from elsewhere stay the same. */
function record(kind: Kind, seq: number, seed: number): Uint8Array {
  const out = new Uint8Array(RECORD);
  out.set(le32(seq).subarray(0, 2));
  const s = JOURNAL[kind].settings;
  for (let i = 0; i < s.size; i++) out[s.to + i] = (i * 7 + seed * 31) & 0xff;
  for (const c of JOURNAL[kind].extra) out.fill(0x42, c.to, c.to + c.size);
  out.set(checkBytes(out), BODY_END);
  return out;
}

const block = (...records: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(BLOCK).fill(0xff);
  records.forEach((r, i) => out.set(r, i * RECORD));
  return out;
};

interface Fault {
  /** Runs instead of, or after, the camera's save. */
  save?: (camera: FakeCamera, kind: Kind) => 'skip' | void;
  afterSave?: (camera: FakeCamera, kind: Kind) => void;
}

class FakeCamera implements CameraSession {
  readonly kind = 'fake';
  memory = new Map<number, number>();
  blocks = new Map<number, Uint8Array>();
  home: Record<Kind, number> = { custom: 891, main: 911 };
  debug = 0;
  saves: Kind[] = [];
  gone = false;
  callsAfterGone = 0;
  debugStuck = false;
  private started = new Map<number, string>();
  fault: Fault;

  constructor(opts: { main?: number; fault?: Fault } = {}) {
    this.fault = opts.fault ?? {};
    this.poke(XT1.vtableSlot, le32(XT1.stockFn));
    this.poke(CODE[0][0], CODE_BYTES);
    this.poke(0x00b6e384, le32(1));
    for (let i = 0; i < 6; i++) this.put('custom', 891, i, record('custom', i, i < 5 ? 1 : 9)); // record 5 is the reset
    for (let i = 0; i < 31; i++) this.put('main', 942, i, record('main', 3813 + i, 2));
    const n = opts.main ?? 3; // records in the current main block; the reset is the second
    for (let i = 0; i < n; i++) this.put('main', 911, i, record('main', 3844 + i, i < 1 ? 3 : 8));
    this.blocks.set(910, new Uint8Array(BLOCK).fill(0xff).fill(7, 0, 900)); // a log, not settings
    for (const kind of ['custom', 'main'] as const) {
      const j = JOURNAL[kind], now = this.newest(kind);
      this.poke(j.handle, le32(HANDLES[kind]));
      this.poke(HANDLES[kind], new Uint8Array(16).fill(1));
      this.poke(j.last, now);
      this.poke(j.draft, now);
      for (const c of [j.settings, ...j.extra]) this.poke(c.ram, now.subarray(c.to, c.to + c.size));
    }
  }
  put(kind: Kind, block: number, slot: number, bytes: Uint8Array): void {
    if (!this.blocks.has(block)) this.blocks.set(block, new Uint8Array(BLOCK).fill(0xff));
    this.blocks.get(block)!.set(bytes, slot * RECORD);
    this.home[kind] = block;
  }
  slots(kind: Kind): number {
    const d = this.blocks.get(this.home[kind])!;
    let n = 0;
    while (d.subarray(n * RECORD, (n + 1) * RECORD).some((b) => b !== 0xff)) n++;
    return n;
  }
  newest(kind: Kind): Uint8Array {
    const n = this.slots(kind) - 1;
    return this.blocks.get(this.home[kind])!.slice(n * RECORD, (n + 1) * RECORD);
  }
  poke(address: number, data: Uint8Array): void {
    data.forEach((b, i) => this.memory.set(address + i, b));
  }
  peek(address: number, size: number): Uint8Array {
    return Uint8Array.from({ length: size }, (_, i) => this.memory.get(address + i) ?? 0);
  }
  private check(): void {
    if (!this.gone) return;
    this.callsAfterGone++;
    throw new Error('USB device is gone');
  }
  async readPacket(address: number, length: number): Promise<Uint8Array> {
    this.check();
    assert.ok(length <= 248);
    return this.peek(address, length);
  }
  async writePacket(address: number, data: Uint8Array): Promise<void> {
    this.check();
    assert.equal(this.debug, 1, 'write without the debug byte');
    this.poke(address, data);
  }
  async readConfigByte(): Promise<number> {
    this.check();
    return this.debug;
  }
  async writeConfigByte(offset: number, value: number): Promise<void> {
    this.check();
    assert.equal(offset, XT1.debugOffset);
    if (this.debugStuck && value === 0) throw new Error('debug byte did not answer');
    this.debug = value;
  }
  async close(): Promise<void> {}

  async research(): Promise<{ ok: boolean; detail: string }> {
    this.check();
    const stub = u32(this.peek(XT1.vtableSlot, 4), 0);
    const code = this.peek(stub, 0x100).join();
    // The real processor may keep running what it saw here first.
    assert.equal(this.started.get(stub) ?? code, code, 'a program was replaced after it had run');
    this.started.set(stub, code);
    const runs = (program: Uint8Array): boolean => program.every((b, i) => this.memory.get(stub + i) === b);
    let result = 0;
    if (runs(readStub())) {
      const page = u32(this.peek(XT1.paramAddress, 4), 0);
      assert.equal(u32(this.peek(XT1.paramAddress + 4, 4), 0), 1);
      const at = (page % 64) * PAGE;
      this.poke(BUFFER, this.blocks.get(Math.floor(page / 64))?.subarray(at, at + PAGE) ?? new Uint8Array(PAGE).fill(0xff));
      result = 0x0a;
    } else {
      const kind = (['custom', 'main'] as const).find((k) => runs(saveStub(k)));
      assert.ok(kind, 'unknown program');
      this.saves.push(kind);
      if (this.fault.save?.(this, kind) !== 'skip') this.save(kind);
      this.fault.afterSave?.(this, kind);
      this.check();
    }
    this.poke(XT1.signatureAddress, Uint8Array.from([...le32(XT1.signatureValue), ...le32(result)]));
    return { ok: true, detail: 'fake' };
  }
  private save(kind: Kind): void {
    const j = JOURNAL[kind], out = this.peek(j.draft, RECORD), seq = seqOf(this.newest(kind)) + 1;
    for (const c of [j.settings, ...j.extra]) out.set(this.peek(c.ram, c.size), c.to);
    out.set(le32(seq).subarray(0, 2));
    out.set(checkBytes(out), BODY_END);
    this.blocks.get(this.home[kind])!.set(out, this.slots(kind) * RECORD);
    this.poke(j.last, out);
    this.poke(j.draft, out);
  }
}

const settings = (kind: Kind, r: Uint8Array): Uint8Array => r.slice(2, BODY_END);
async function run(camera: FakeCamera, command: 'list' | 'restore', choice: Partial<Record<Kind, number>> = {}, write = false) {
  const said: string[] = [], kept: string[] = [];
  let error: unknown;
  try {
    await runCommand({ command, choice, write }, camera, new StageLog('test'), (l) => said.push(l), (name) => kept.push(name), CODE);
  } catch (e) {
    error = e;
  }
  return { said, kept, error: error as Error | undefined };
}
const OLD = { custom: 4, main: 3844 };
function assertIdle(camera: FakeCamera): void {
  assert.equal(u32(camera.peek(XT1.vtableSlot, 4), 0), XT1.stockFn, 'vtable[3] restored');
  assert.equal(camera.debug, 0, 'debug byte restored');
}

test('settings: list shows both journals across blocks, keeps a backup and saves nothing', async () => {
  const camera = new FakeCamera();
  const { said, kept, error } = await run(camera, 'list');
  assert.equal(error, undefined);
  assert.deepEqual(kept, ['block-891', 'block-911', 'block-942', 'last-custom', 'last-main']);
  assert.ok(said.some((l) => /^ +5 .*as after a reset|^ +5 .*<- now/.test(l)));
  assert.ok(said.some((l) => l.includes('3813')) && said.some((l) => /3846 .*<- now/.test(l)));
  assert.deepEqual(camera.saves, []);
  assertIdle(camera);
});

test('settings: restore checks everything but saves nothing without --yes-write-nand', async () => {
  const camera = new FakeCamera();
  const { said, error } = await run(camera, 'restore', OLD);
  assert.equal(error, undefined);
  assert.match(said.at(-1)!, /nothing was saved/);
  assert.deepEqual(camera.saves, []);
  assertIdle(camera);
});

test('settings: restore adds one record to each journal, with the old settings', async () => {
  const camera = new FakeCamera();
  const { said, error } = await run(camera, 'restore', OLD, true);
  assert.equal(error, undefined);
  assert.match(said.at(-1)!, /RESTORED/);
  assert.deepEqual(camera.saves, ['custom', 'main']);
  assert.deepEqual(settings('custom', camera.newest('custom')), settings('custom', record('custom', 4, 1)));
  assert.deepEqual(settings('main', camera.newest('main')), settings('main', record('main', 3844, 3)));
  assert.equal(seqOf(camera.newest('custom')), 6);
  assert.equal(seqOf(camera.newest('main')), 3847);
  assertIdle(camera);
});

test('settings: one journal alone, from the older block', async () => {
  const camera = new FakeCamera();
  const { error } = await run(camera, 'restore', { main: 3820 }, true);
  assert.equal(error, undefined);
  assert.deepEqual(camera.saves, ['main']);
});

test('settings: the current record needs no save', async () => {
  const camera = new FakeCamera();
  const { said } = await run(camera, 'restore', { custom: 5 }, true);
  assert.match(said.at(-1)!, /Nothing to do/);
  assert.deepEqual(camera.saves, []);
});

const refusals: [string, RegExp, (c: FakeCamera) => void, Partial<Record<Kind, number>>?][] = [
  ['an unknown record', /no record 77/, () => {}, { custom: 77 }],
  ['other firmware', /not stock 5\.52/, (c) => c.poke(CODE[0][0], Uint8Array.of(9))],
  ['a used vtable slot', /not the stock routine/, (c) => c.poke(XT1.vtableSlot, le32(0x60100000))],
  ['a closed journal', /has not opened/, (c) => c.poke(HANDLES.custom, new Uint8Array(16))],
  ['memory that differs from the last record', /memory differs/, (c) => c.poke(JOURNAL.main.extra[0].ram, Uint8Array.of(1))],
  ['data after the last record', /not blank/, (c) => c.blocks.get(891)!.fill(0, 60 * RECORD, 60 * RECORD + 4)],
  ['a run after another tool without a battery pull', /another tool has run/, (c) => {
    c.poke(XT1.signatureAddress, le32(XT1.signatureValue));
    c.poke(XT1.stubAddress, Uint8Array.of(1, 2, 3));
  }],
  ['a run after a NAND dump without a battery pull', /another tool has run/, (c) => {
    c.poke(XT1.signatureAddress, le32(XT1.signatureValue));
    c.poke(XT1.stubAddress, readStub());
  }],
  ['a journal with a gap', /not a normal settings journal/, (c) => c.blocks.get(891)!.set([1], 2 * RECORD + 40)],
  ['a possible newer block', /newer block/, (c) => c.blocks.set(950, block(record('main', 3847, 5)))],
  ['an old record that differs elsewhere', /does not restore/, (c) => {
    const r = record('custom', 4, 1);
    r[JOURNAL.custom.extra[0].to] ^= 1;
    r.set(checkBytes(r), BODY_END);
    c.put('custom', 891, 4, r);
  }],
  ['a last record that is missing from the storage', /not the newest one/, (c) => c.blocks.get(891)!.set([1], 5 * RECORD + 40)],
];
for (const [name, message, change, choice] of refusals)
  test(`settings: refuses ${name}`, async () => {
    const camera = new FakeCamera();
    change(camera);
    const { error } = await run(camera, 'restore', choice ?? OLD, true);
    assert.match(error?.message ?? '', message);
    assert.deepEqual(camera.saves, []);
  });

test('settings: check, then restore, in one session without a battery pull', async () => {
  const camera = new FakeCamera();
  for (const write of [false, true]) assert.equal((await run(camera, 'restore', OLD, write)).error, undefined);
  assert.deepEqual(camera.saves, ['custom', 'main']);
});

test('settings: a full block: says whether the chosen record would survive the next save', async () => {
  for (const [seq, message] of [[3844, /survives that/], [3820, /IS IN THAT OLDER BLOCK/]] as const) {
    const camera = new FakeCamera({ main: 31 });
    const { error } = await run(camera, 'restore', { main: seq }, true);
    assert.match(error?.message ?? '', message);
    assert.deepEqual(camera.saves, []);
  }
});

test('settings: a block of the other journal that happens to fit is not mixed in', async () => {
  const camera = new FakeCamera();
  camera.blocks.delete(942); // main starts at 3844; give it a C1 to C7 block that ends at 3843
  camera.blocks.set(900, block(...Array.from({ length: 5 }, (_, i) => record('custom', 3839 + i, 4))));
  const { error } = await run(camera, 'restore', { main: 3843 }, true);
  assert.match(error?.message ?? '', /no record 3843/);
});

test('settings: a cleanup error does not hide an uncertain save', async () => {
  const camera = new FakeCamera({ fault: { save: () => 'skip' } });
  camera.debugStuck = true;
  const { error } = await run(camera, 'restore', OLD, true);
  assert.ok(error instanceof RestoreError);
  assert.equal(error.uncertain, 'custom');
});

const failures: [string, RegExp, Fault][] = [
  ['a save that does nothing', /own copy is not/, { save: () => 'skip' }],
  ['a record damaged in the storage', /new record in the storage/, { afterSave: (c, k) => c.blocks.get(c.home[k])!.set([0x55], (c.slots(k) - 1) * RECORD + 80) }],
  ['another block that was erased', /block 942 changed too/, { afterSave: (c) => c.blocks.get(942)!.fill(0xff) }],
];
for (const [name, message, fault] of failures)
  test(`settings: stops after ${name}, without a second save`, async () => {
    const camera = new FakeCamera({ fault });
    const { error } = await run(camera, 'restore', OLD, true);
    assert.ok(error instanceof RestoreError);
    assert.match(error.message, message);
    assert.equal(error.uncertain, 'custom');
    assert.deepEqual(camera.saves, ['custom']);
    assertIdle(camera);
  });

test('settings: a failure in the second save reports the first as saved', async () => {
  const camera = new FakeCamera({ fault: { save: (_, kind) => (kind === 'main' ? 'skip' : undefined) } });
  const { error } = await run(camera, 'restore', OLD, true);
  assert.ok(error instanceof RestoreError);
  assert.deepEqual([error.saved, error.uncertain], [['custom'], 'main']);
});

test('settings: after a USB drop during a save, nothing more is sent', async () => {
  const camera = new FakeCamera({ fault: { save: (c) => void (c.gone = true) } });
  const { error } = await run(camera, 'restore', OLD, true);
  assert.ok(error instanceof RestoreError);
  assert.equal(error.uncertain, 'custom');
  // The dropped call itself, then one attempt to put the stock routine back.
  assert.equal(camera.callsAfterGone, 2);
});
