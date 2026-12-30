// Bring back an X-T1's own settings (5.52) after a factory reset, over USB in
// service mode. The camera saves its settings as a journal of small records, and
// the records from before a reset stay there for a while.
//
//   node usbloader/restore-settings.ts list
//   node usbloader/restore-settings.ts restore --custom <n> --main <n>
//   node usbloader/restore-settings.ts restore --custom <n> --main <n> --yes-write-nand
//
// UNLIKE THE REST OF THIS REPOSITORY, THE LAST FORM WRITES TO THE NAND. It puts the
// old values in the camera's memory and calls the camera's own save routines, which
// append one record each. It never sends a NAND command itself. If an append fails,
// the firmware may erase an older journal block and try again: hence the backup that
// every run makes first. Without --yes-write-nand nothing is saved.
//
// Worked once, on one camera (2026-12-24): justjake/x70view#3463.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { StageLog } from './journal.ts';
import { RelaySession } from './relay.ts';
import { ensureDebug, Memory, type CameraSession, type Trace } from './session.ts';
import { XT1 } from './xt1.ts';
import { equalBytes, hex, le32, sha256, u32 } from './util.ts';

export const PAGE = 2048;
export const BLOCK = 64 * PAGE;
export const RECORD = 0x200;
/** Bytes 2 to here hold settings; the 20 check bytes follow. */
export const BODY_END = 0x1ec;
/** Blocks the camera manages itself: settings, logs. The numbers move, so all are searched. */
export const FIRST_BLOCK = 890;
export const LAST_BLOCK = 1023;

const BUFFER = 0x41d40000; // same read buffer as nand-dump/dump-nand-full.js
const NAND_READ = 0x008f6034;
const STATUS_ECC = 0x0a; // these pages have no controller ECC, but their data arrives
const JOURNALS_READY = 0x00b6e384;
/** Start, length and SHA-256 of the stock code this tool relies on. */
export type CodeCheck = readonly [address: number, size: number, sha256: string];
export const CODE: readonly CodeCheck[] = [
  [0x0087edb0, 0xfc, 'b28a523820ab0a887bd81f96622b27068022f3f4a54b6d0ff188776535aa44b7'], // save C1 to C7
  [0x0087da04, 0xe0, 'f92a86ede20b758fa4cd58c2e515f3194c0d78beacd0b377123436582d6132ac'], // save the main settings
  [0x008837a0, 0x1b0, 'e37a8310f1b7bddfb9d3b9efd4cba1bd58224c3dd4bff1ad8680464b38366a0f'], // append a record
  [0x008843c0, 0x128, '38dbeb418bc52c9a3c52f554b217ad0ba624b12c762e75f13b896b0622a4f719'], // write it
  [0x0087d220, 0xe0, '1691859f69cda7e435272952513071d043d393e2ae44ded50cbf1742a3f6b953'], // check bytes
  [NAND_READ, 0x80, '203a378ce7aef55f90c0d89879fc65929cc28731052086ffb8b5a9a077f64679'], // read a page
];

export type Kind = 'custom' | 'main';
interface Copy { ram: number; size: number; to: number }
interface Journal {
  title: string;
  save: number;
  /** Pointer to the open journal. */
  handle: number;
  /** The record the firmware last saved or loaded, and the one it builds the next in. */
  last: number;
  draft: number;
  /** The settings this tool sends, then everything else the save routine copies along. */
  settings: Copy;
  extra: readonly Copy[];
  /** Records per journal block. Main: seen on a camera (slot 30, then a new block).
   *  Custom: from the firmware's setup call (254 records in two blocks), not seen. */
  slots: number;
}
export const JOURNAL: Record<Kind, Journal> = {
  custom: {
    title: 'C1 to C7', save: 0x0087edb0, handle: 0x00b6e170, last: 0x00b6df70, draft: 0x00b6e178, slots: 127,
    settings: { ram: 0x40cb3c94, size: 0x1c0, to: 0x4 },
    extra: [{ ram: 0x40cb3e54, size: 0x28, to: 0x1c4 }],
  },
  main: {
    title: 'main settings', save: 0x0087da04, handle: 0x00b6df68, last: 0x40cb4474, draft: 0x40cb4274, slots: 31,
    settings: { ram: 0x40cb3ad4, size: 0x180, to: 0x48 },
    extra: [
      { ram: 0x40cb3c54, size: 0x40, to: 0x4 }, { ram: 0x40cb3e7c, size: 0x20, to: 0x1c8 },
      { ram: 0x00a7c55d, size: 1, to: 0x1e8 }, { ram: 0x00a7c563, size: 1, to: 0x1e9 },
    ],
  },
};
const KINDS: readonly Kind[] = ['custom', 'main'];

// One place per program. A place the camera has run code from is never reused for
// other code: its processor may still hold the old instructions.
const READ_STUB = XT1.stubAddress;
const SAVE_STUB: Record<Kind, number> = { custom: XT1.stubAddress + 0x100, main: XT1.stubAddress + 0x200 };

function program(build: (words: number[], load: (r: number, v: number) => void, movw: (r: number, v: number) => number) => void): Uint8Array {
  const words: number[] = [];
  const movw = (r: number, v: number): number => (0xe3000000 | ((v >>> 12) << 16) | (r << 12) | (v & 0xfff)) >>> 0;
  const movt = (r: number, v: number): number => (0xe3400000 | ((v >>> 12) << 16) | (r << 12) | (v & 0xfff)) >>> 0;
  const load = (r: number, v: number): void => void words.push(movw(r, v & 0xffff), movt(r, v >>> 16));
  words.push(0xe92d41f0); // push {r4-r8, lr}
  build(words, load, movw);
  load(6, XT1.signatureAddress);
  load(7, XT1.signatureValue);
  words.push(0xe5867000, 0xe5860004, 0xe3a00000, 0xe8bd81f0); // marker, result, return 0
  const out = new Uint8Array(words.length * 4);
  words.forEach((w, i) => out.set(le32(w), i * 4));
  return out;
}
/** The read stub of nand-dump/dump-nand-full.js, word for word. */
export const readStub = (): Uint8Array => program((words, load, movw) => {
  load(4, XT1.paramAddress);
  words.push(0xe5940000, 0xe5941004); // r0 = page, r1 = count
  load(2, BUFFER);
  words.push(0xe3a03000, 0xe24dd008, 0xe3a04001, 0xe58d4000, movw(4, 0x2710), 0xe58d4004);
  load(5, NAND_READ);
  words.push(0xe12fff35, 0xe28dd008); // blx r5; add sp, sp, #8
});
export const saveStub = (kind: Kind): Uint8Array => program((words, load) => {
  load(5, JOURNAL[kind].save);
  words.push(0xe12fff35);
});

export const seqOf = (r: Uint8Array): number => r[0] | (r[1] << 8);
const nextSeq = (n: number): number => (n + 1) & 0x7fff; // 15-bit counter
const blank = (r: Uint8Array): boolean => r.every((b) => b === 0xff);
const body = (r: Uint8Array): Uint8Array => r.subarray(2, BODY_END);
const sameBody = (a: Uint8Array, b: Uint8Array): boolean => equalBytes(body(a), body(b));
export const changedBytes = (a: Uint8Array, b: Uint8Array): number => body(a).reduce((n, x, i) => n + Number(x !== b[i + 2]), 0);

/** The 20 check bytes (0x0087d220): one parity bit per word, then the XOR of all words. */
export function checkBytes(record: Uint8Array): Uint8Array {
  const out = new Uint8Array(RECORD - BODY_END);
  let column = 0;
  for (let i = 0; i < BODY_END / 4; i++) {
    let word = u32(record, i * 4);
    column ^= word;
    let odd = 0;
    for (; word; word = (word & (word - 1)) >>> 0) odd ^= 1;
    if (odd) out[i >> 3] |= 1 << (i & 7);
  }
  out.set(le32(column), 16);
  return out;
}
const valid = (r: Uint8Array): boolean => !blank(r) && r.some((b) => b !== 0) && equalBytes(r.subarray(BODY_END, RECORD), checkBytes(r));

export interface SavedRecord { seq: number; block: number; slot: number; bytes: Uint8Array }

export function recordsOf(block: number, data: Uint8Array): SavedRecord[] {
  const out: SavedRecord[] = [];
  for (let slot = 0; slot * RECORD < data.length; slot++) {
    const bytes = data.subarray(slot * RECORD, (slot + 1) * RECORD);
    if (valid(bytes)) out.push({ seq: seqOf(bytes), block, slot, bytes: bytes.slice() });
  }
  return out;
}

/** Records in slots 0, 1, 2... with consecutive numbers, and nothing invalid in between. */
const unbroken = (r: SavedRecord[]): boolean => r.every((x, i) => x.slot === i && x.seq === r[0].seq + i);

/** The records of one journal, oldest first: the block with the last saved record, and
 *  the full block before it, if it is still there. A journal has two blocks. */
export function journalRecords(blocks: Map<number, Uint8Array>, last: Uint8Array, kind: Kind): SavedRecord[] {
  const { title, slots } = JOURNAL[kind];
  const perBlock = [...blocks].map(([b, d]) => recordsOf(b, d)).filter((r) => r.length > 0);
  const homes = perBlock.filter((r) => sameBody(r.at(-1)!.bytes, last));
  if (homes.length === 0) throw new Error(`${title}: the camera's last saved record is not the newest one in the storage`);
  if (homes.length > 1) throw new Error(`${title}: more than one block ends with the last saved record`);
  const home = homes[0], newest = home.at(-1)!;
  if (!unbroken(home) || home.length > slots) throw new Error(`${title}: block ${newest.block} is not a normal settings journal`);
  if (newest.seq > 0x7000) throw new Error(`${title}: the record counter is close to starting over, which this tool does not handle`);
  if (perBlock.some((r) => r !== home && r[0].seq === newest.seq + 1)) throw new Error(`${title}: there may be a newer block than the one in the camera's memory`);
  // The firmware only starts a new block when the one before is full.
  const before = perBlock.filter((r) => r !== home && r.length === slots && unbroken(r) && r.at(-1)!.seq === home[0].seq - 1);
  if (before.length > 1) throw new Error(`${title}: more than one block could come before record ${home[0].seq}`);
  return [...(before[0] ?? []), ...home];
}

export interface RestoreContext {
  memory: Memory;
  trace: Trace;
  say: (line: string) => void;
  /** Called with everything read from the storage, before anything is saved, and after. */
  keep: (name: string, data: Uint8Array) => void;
}

export interface Plan { kind: Kind; from: SavedRecord; now: SavedRecord; wanted: Uint8Array }

/** What the user sees when a step stops. `uncertain` means a save may still be running. */
export class RestoreError extends Error {
  readonly saved: Kind[];
  readonly uncertain: Kind | null;
  constructor(message: string, saved: Kind[], uncertain: Kind | null) {
    super(message);
    this.saved = saved;
    this.uncertain = uncertain;
  }
}

export class SettingsRestore {
  readonly ctx: RestoreContext;
  readonly code: readonly CodeCheck[];
  /** True once the camera could not confirm that its own routine is back in vtable[3]. */
  lost = false;
  blocks = new Map<number, Uint8Array>();

  constructor(ctx: RestoreContext, code: readonly CodeCheck[] = CODE) {
    this.ctx = ctx;
    this.code = code;
    const m = ctx.memory;
    m.allow({ address: READ_STUB, size: 0x300, why: 'three small programs' });
    m.allow({ address: XT1.paramAddress, size: 8, why: 'page number and count' });
    m.allow({ address: XT1.signatureAddress, size: 8, why: 'signature' });
    m.allow({ address: BUFFER, size: PAGE, why: 'read buffer' });
    m.allow({ address: XT1.vtableSlot, size: 4, why: 'vtable[3]' });
  }

  /** Check the firmware and place the programs. Reads and scratch memory only. */
  async prepare(): Promise<void> {
    const { memory } = this.ctx;
    const slot = await memory.read32(XT1.vtableSlot);
    if (slot !== XT1.stockFn) throw new Error(`vtable[3] holds ${hex(slot)}, not the stock routine: pull the battery and start again`);
    for (const [address, size, want] of this.code)
      if (sha256(await memory.read(address, size)) !== want) throw new Error(`the code at ${hex(address)} is not stock 5.52`);
    // The other tools run code from the same place, and only a battery pull clears it.
    const programs: [number, Uint8Array][] = [[READ_STUB, readStub()], [SAVE_STUB.custom, saveStub('custom')], [SAVE_STUB.main, saveStub('main')]];
    if ((await memory.read32(XT1.signatureAddress)) === XT1.signatureValue)
      for (const [address, code] of programs)
        if (!equalBytes(await memory.read(address, code.length), code)) throw new Error('another tool has run since the last battery pull: pull the battery and start again');
    // All three programs go in before the first one runs, as in the run that worked.
    for (const [address, code] of programs) await memory.writeVerified(address, code);
  }

  private async run(stub: number, what: string): Promise<number> {
    const { memory } = this.ctx;
    await memory.write(XT1.signatureAddress, new Uint8Array(8));
    let failure: unknown = null;
    try {
      await memory.write32(XT1.vtableSlot, stub);
      const r = await memory.session.research(XT1.researchTag);
      if (!r.ok) failure = new Error(`${what}: ${r.detail}`);
    } catch (error) {
      failure = error;
    }
    try {
      await memory.write32(XT1.vtableSlot, XT1.stockFn);
      this.lost = (await memory.read32(XT1.vtableSlot)) !== XT1.stockFn;
    } catch (error) {
      this.lost = true;
      failure ??= error;
    }
    if (failure) throw failure;
    if (this.lost) throw new Error("the camera's own routine did not go back in vtable[3]");
    if ((await memory.read32(XT1.signatureAddress)) !== XT1.signatureValue) throw new Error(`${what} did not run`);
    return memory.read32(XT1.signatureAddress + 4);
  }

  private async readPage(page: number, bytes = PAGE): Promise<Uint8Array> {
    const { memory } = this.ctx;
    // A marker at the start, middle and end tells delivered bytes from old ones.
    const mark = Uint8Array.from([0xa5, 0x5a, 0xc3, 0x3c, 0x96, 0x69, 0x0f, 0xf0]);
    const spots = [0, PAGE / 2, PAGE - mark.length];
    for (const at of spots) await memory.write(BUFFER + at, mark);
    await memory.write(XT1.paramAddress, Uint8Array.from([...le32(page), ...le32(1)]));
    const status = await this.run(READ_STUB, `reading page ${page}`);
    if (status !== 0 && status !== STATUS_ECC) throw new Error(`page ${page}: status ${hex(status)}`);
    const data = await memory.read(BUFFER, bytes);
    for (const at of spots) {
      const got = at < bytes ? data.subarray(at, at + mark.length) : await memory.read(BUFFER + at, mark.length);
      if (equalBytes(got, mark)) throw new Error(`page ${page} did not arrive`);
    }
    return data;
  }

  private async readBlock(block: number): Promise<Uint8Array> {
    const out = new Uint8Array(BLOCK);
    for (let i = 0; i < 64; i++) out.set(await this.readPage(block * 64 + i), i * PAGE);
    return out;
  }

  /** Find the journal blocks (a valid record in the first slot), read and keep them. */
  async scan(): Promise<Record<Kind, SavedRecord[]>> {
    const { memory, say, keep } = this.ctx;
    const found: number[] = [];
    for (let block = FIRST_BLOCK; block <= LAST_BLOCK; block++) {
      if (valid(await this.readPage(block * 64, RECORD))) found.push(block);
      if ((block - FIRST_BLOCK) % 20 === 19) say(`searching for the settings: block ${block} of ${LAST_BLOCK}`);
    }
    for (const block of found) {
      say(`reading block ${block}`);
      this.blocks.set(block, await this.readBlock(block));
      keep(`block-${block}`, this.blocks.get(block)!);
    }
    const out = {} as Record<Kind, SavedRecord[]>;
    for (const kind of KINDS) {
      const last = await memory.read(JOURNAL[kind].last, RECORD);
      keep(`last-${kind}`, last);
      out[kind] = journalRecords(this.blocks, last, kind);
    }
    if (out.custom.some((c) => out.main.some((m) => m.block === c.block))) throw new Error('both journals are in the same block');
    return out;
  }

  /** The record the save routine would build now, from everything it copies. */
  private async draft(kind: Kind): Promise<Uint8Array> {
    const { memory } = this.ctx, j = JOURNAL[kind];
    const out = await memory.read(j.draft, RECORD);
    for (const c of [j.settings, ...j.extra]) out.set(await memory.read(c.ram, c.size), c.to);
    return out;
  }

  /** Everything that can be checked without changing a setting. */
  async plan(records: Record<Kind, SavedRecord[]>, choice: Partial<Record<Kind, number>>): Promise<Plan[]> {
    const { memory } = this.ctx, plans: Plan[] = [], full: string[] = [];
    for (const kind of KINDS) {
      const seq = choice[kind], j = JOURNAL[kind];
      if (seq === undefined) continue;
      const from = records[kind].find((r) => r.seq === seq), now = records[kind].at(-1)!;
      if (!from) throw new Error(`${j.title}: there is no record ${seq}`);
      const handle = await memory.read32(j.handle);
      if ((await memory.read32(JOURNALS_READY)) === 0 || handle === 0 || (await memory.read32(handle)) === 0 || (await memory.read32(handle + 8)) === 0)
        throw new Error(`${j.title}: the camera has not opened this journal`);
      if (!sameBody(await this.draft(kind), now.bytes)) throw new Error(`${j.title}: the camera's memory differs from its last saved record`);
      const wanted = now.bytes.slice();
      wanted.set(from.bytes.subarray(j.settings.to, j.settings.to + j.settings.size), j.settings.to);
      if (!sameBody(wanted, from.bytes)) throw new Error(`${j.title}: record ${seq} also differs in bytes this tool does not restore`);
      if (sameBody(wanted, now.bytes)) continue; // already the current settings
      if (now.slot + 1 >= j.slots) {
        const start = `${j.title}: the current journal block is full, so the next save erases the older one. `;
        if (from.block === now.block) full.push(`${start}Record ${seq} is in the current block and survives that: use the camera normally for a moment (change a setting, switch it off), then run list again`);
        // The more urgent message goes first.
        else full.unshift(`${start}RECORD ${seq} IS IN THAT OLDER BLOCK. Don't use the camera until you have copied the backup of this run: this tool can't restore from a backup file`);
        continue;
      }
      const data = this.blocks.get(now.block)!;
      if (!blank(data.subarray((now.slot + 1) * RECORD))) throw new Error(`${j.title}: the space after the last record is not blank`);
      wanted.set(le32(nextSeq(now.seq)).subarray(0, 2), 0);
      wanted.set(checkBytes(wanted), BODY_END);
      plans.push({ kind, from, now, wanted });
    }
    if (full.length > 0) throw new Error(full[0]);
    return plans;
  }

  /** WRITES TO THE NAND, through the camera's own save routines. Never retries a save. */
  async apply(plans: Plan[]): Promise<Kind[]> {
    const { memory, say, keep, trace } = this.ctx;
    const saved: Kind[] = [];
    let uncertain: Kind | null = null;
    try {
      for (const { kind, now, wanted } of plans) {
        const j = JOURNAL[kind], c = j.settings;
        memory.allow({ address: c.ram, size: c.size, why: `settings in memory: ${j.title}` });
        await memory.writeVerified(c.ram, wanted.subarray(c.to, c.to + c.size));
        if (!sameBody(await this.draft(kind), wanted)) throw new Error('the camera would save something else than the chosen record');
        const stub = saveStub(kind);
        if (!equalBytes(await memory.read(SAVE_STUB[kind], stub.length), stub)) throw new Error('the save program changed in the camera');
        say(`saving ${j.title}`);
        trace('save', { kind, routine: hex(j.save) });
        uncertain = kind;
        await this.run(SAVE_STUB[kind], `saving ${j.title}`); // always answers 0: only the storage counts
        if (!sameBody(await memory.read(j.last, RECORD), wanted)) throw new Error("the camera's own copy is not what was sent");
        for (const [block, before] of this.blocks) {
          say(`checking block ${block}`);
          const after = await this.readBlock(block);
          keep(`after-${kind}-block-${block}`, after);
          const expected = before.slice();
          if (block === now.block) expected.set(wanted, (now.slot + 1) * RECORD);
          if (!equalBytes(after, expected)) throw new Error(block === now.block ? 'the new record in the storage is not right' : `block ${block} changed too`);
          this.blocks.set(block, after);
        }
        saved.push(kind);
        uncertain = null;
      }
    } catch (error) {
      throw new RestoreError(error instanceof Error ? error.message : String(error), saved, uncertain);
    }
    return saved;
  }
}

/** One line per record. A factory reset is one big step, in both journals. */
export function describe(kind: Kind, records: SavedRecord[]): string[] {
  const lines = [`${JOURNAL[kind].title} (restore with --${kind} <record>)`];
  records.forEach((r, i) => {
    const changed = i === 0 ? '' : `  ${String(changedBytes(records[i - 1].bytes, r.bytes)).padStart(3)} bytes changed`;
    const slots = Array.from({ length: 7 }, (_, k) => r.bytes.subarray(4 + k * 0x40, 4 + (k + 1) * 0x40));
    const alike = kind === 'custom' && slots.every((s) => equalBytes(s, slots[0])) ? '  C1 to C7 all the same, as after a reset' : '';
    lines.push(`  ${String(r.seq).padStart(5)}${changed}${alike}${i === records.length - 1 ? '  <- now' : ''}`);
  });
  return lines;
}

const USAGE = `usage: node usbloader/restore-settings.ts list
       node usbloader/restore-settings.ts restore [--custom <record>] [--main <record>] [--yes-write-nand]
options: --port <n> (8765), --log-dir <dir>
`;

export async function runCommand(
  opts: { command: 'list' | 'restore'; choice: Partial<Record<Kind, number>>; write: boolean },
  session: CameraSession, log: StageLog, say: (line: string) => void, keep: RestoreContext['keep'], code: readonly CodeCheck[] = CODE,
): Promise<void> {
  const memory = new Memory(session);
  const restoreDebug = await ensureDebug(session, log.trace);
  const tool = new SettingsRestore({ memory, trace: log.trace, say, keep }, code);
  try {
    await tool.prepare();
    const records = await tool.scan();
    if (opts.command === 'list') {
      for (const kind of KINDS) describe(kind, records[kind]).forEach(say);
      return;
    }
    const plans = await tool.plan(records, opts.choice);
    if (plans.length === 0) return say('The chosen records are already the current settings. Nothing to do.');
    for (const p of plans) say(`${JOURNAL[p.kind].title}: record ${p.from.seq} can be restored (${changedBytes(p.now.bytes, p.wanted)} bytes differ from now)`);
    if (!opts.write) return say('Checks passed, nothing was saved. Add --yes-write-nand to restore.');
    const saved = await tool.apply(plans);
    log.result.saved = saved;
    say(`RESTORED and read back: ${saved.map((k) => JOURNAL[k].title).join(', ')}.`);
  } finally {
    // Unless the camera confirmed that its own routine is back, send it nothing more.
    // A failure here must not hide what happened to a save. The battery pull resets the byte.
    if (!tool.lost) await restoreDebug().catch((error) => log.trace('debug-flag-not-restored', { error: String(error) }));
  }
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { custom: { type: 'string' }, main: { type: 'string' }, 'yes-write-nand': { type: 'boolean', default: false }, port: { type: 'string', default: '8765' }, 'log-dir': { type: 'string' } },
  });
  const [command, ...rest] = positionals;
  const choice: Partial<Record<Kind, number>> = {};
  for (const kind of KINDS) {
    const v = values[kind];
    if (v === undefined) continue;
    if (!/^\d+$/.test(v)) throw new Error(`--${kind} needs a record number from list`);
    choice[kind] = Number(v);
  }
  const chosen = Object.keys(choice).length > 0;
  if ((command !== 'list' && command !== 'restore') || rest.length > 0 || (command === 'restore') !== chosen || (command === 'list' && values['yes-write-nand'])) {
    process.stderr.write(USAGE);
    return 2;
  }
  const say = (line: string): void => void process.stdout.write(line + '\n');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const logDir = values['log-dir'] ?? process.env.USBLOADER_LOG_DIR ?? join(process.env.USBLOADER_PRIVATE_DIR ?? join(root, 'xt1-private'), 'logs');
  const log = new StageLog(`settings-${command}`);
  const dir = join(logDir, `settings-${log.startedAt.toISOString().replaceAll(':', '-').replace(/\..*/, '')}`);
  mkdirSync(dir, { recursive: true });
  let wait = false;
  const relay = new RelaySession(Number(values.port), { transferTimeoutMs: 20_000 });
  await relay.listen();
  say(`In the fujimod dev page: F5, F12, paste this line, Enter:\n  ${relay.snippet()}`);
  await relay.hello;
  say(`camera page connected. Backup of the settings blocks: ${dir}`);
  try {
    await runCommand({ command, choice, write: values['yes-write-nand']! }, relay, log, say, (name, data) => writeFileSync(join(dir, `${name}.bin`), data, { flag: 'wx' }));
    log.ok = true;
  } catch (error) {
    log.error = error instanceof Error ? error.message : String(error);
    say(`STOPPED: ${log.error}`);
    if (error instanceof RestoreError) {
      if (error.saved.length > 0) say(`Saved and read back before that: ${error.saved.map((k) => JOURNAL[k].title).join(', ')}.`);
      if (error.uncertain) say(`Not certain: ${JOURNAL[error.uncertain].title}. Do not run it again.`);
      wait = error.uncertain !== null;
      log.result = { saved: error.saved, uncertain: error.uncertain };
    }
    if (!(error instanceof RestoreError && (error.uncertain || error.saved.length > 0))) say('No setting was saved.');
  }
  await relay.close().catch(() => {});
  try {
    log.write(logDir, { backup: dir });
  } catch (error) {
    say(`the log could not be written: ${String(error)}`);
  }
  say(`${wait ? 'WAIT ONE MINUTE, then PULL' : 'PULL'} THE BATTERY to leave service mode. The OFF switch there can reset all settings.`);
  return log.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    process.stderr.write(`restore-settings: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  });
