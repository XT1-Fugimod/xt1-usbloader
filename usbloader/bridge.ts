// Two optional stages around the SD card bridge code of the X-T1 NAND
// bootloader (justjake/x70view#4129, commit 16dea7c):
//
//   bridge-facts  read-only: the reads of upstream card_bridge_live_check.py,
//                 in the same order, with the same allowlist;
//   bridge-test   RAM only: upstream card_bridge_ram_test.py's request
//                 sequence (NONE, 10 x TIMER, BRIDGE), run through the proven
//                 usbloader stub (vtable[3] + Research(0x10), restored in
//                 finally) instead of the firmware query callback and its cache
//                 routines, which froze our camera. Nothing is written to the
//                 configuration scratch slot.
//
// Host-tool data only: none of these addresses goes into emulated peripherals.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModImage } from './image.ts';
import { readJournal, type StageLog } from './journal.ts';
import { allowScratch, ensureDebug, Memory, runStub, type CameraSession, type StubRun } from './session.ts';
import { verdictOf } from './stages.ts';
import { DEFAULT_LAYOUT, Op, type StubLayout, type StubOp } from './stub.ts';
import { XT1 } from './xt1.ts';
import { contains, equalBytes, hex, overlaps, sha256, u32, type Range } from './util.ts';

/** Stock 5.52 facts the bridge code rests on (research/xt1-card-bridge-startup.md upstream). */
export const BRIDGE = {
  startRoutine: { address: 0x00904658, size: 536 },
  program: { address: 0x00ae1370, size: 0x6200 },
  /** Stock's SATA host lock (semaphore 0x35); the unlock follows it at +0x20. */
  lock: { address: 0x00903e3c, size: 52 },
  unlock: 0x00903e5c,
  configPointer: 0x00c285bc,
  linkOffset: 0x4341,
  linkSize: 54,
  identify: 0x00be1590,
  /** IDENTIFY words upstream reads. Words 10-19 (the card's serial number) never are. */
  identifyWords: [0, 47, 49, 53, 60, 61, 80, 83, 86, 88, 149] as readonly number[],
  /** Stock's SATA interrupt registration: zero between commands. */
  handler: 0x00be157c,
  /** Kernel millisecond tick, 10 per timer interrupt. */
  tick: 0xfff004c4,
  /** The register allowlist, in upstream's reading order; 4-byte reads only. */
  registers: {
    divider: 0xfff8801c,
    reset: 0xfff89080,
    presence: 0xfff893d4,
    timerReload: 0xfff91004,
    timerControl: 0xfff91008,
  },
  dividerMask: 0x7,
  resetPin: 9,
  /** card_contacts.detect: GPIO 15.1, active low. */
  presenceMask: 0x2,
  presenceInserted: 0x0,
  /** Stock's kernel timer: reload 30,000 (byte reads give its low byte 0x30), control 0x23. */
  timerReloadLow: 0x30,
  timerControl: 0x23,
  /** Where the test runs: the RAM proven free on the camera ('main'). */
  base: 0x01d40000,
  requestOffset: 0xce0,
  bufferOffset: 0x1180,
  bufferBytes: 0x40000,
  cacheLine: 32,
  deadlineMs: 8000,
  delayUs: 4000,
  timerCalls: 10,
  timerRatio: 16,
  tolerance: 0.1,
  bootCountsPerSecond: 187_500,
  file: { name: 'FM_EXR2.BIN', bytes: 200_003, crc32: 0x461ad6d5 },
  /** FM_fat32_load_root_file: the file is not in the root directory. */
  loadedNoFile: -3,
  image: { sha256: '796b0ccfe52542bcb7015ce0f8283bf72a2fa5a8c1f8b8b32b5c5e3b57b3de72', bytes: 3284, relocations: 35 },
} as const;

/** What stock 5.52 holds there (hashed from the decoded firmware and upstream's tools). */
export interface BridgeReference {
  startRoutine: string;
  program: string;
  lock: string;
  link: string;
  configValue: number;
}

export const STOCK_REFERENCE: BridgeReference = {
  startRoutine: 'ba551fd5f39e1dec398aa5af2e62cde33ccd46fe3ba1d65fad47c4e975b48bed',
  program: '07cb2c21ab38fc248aed1251cd258d78013fb3974dbe7d875c595284ce0daeff',
  lock: 'd48efbc4a2e2fb2c415aced073089cd1e662571c80c5b8bb864dcb534649ddb0',
  link: '724f408c1e5a833d224bbe4b523b366abfd73d9aec13c5f4a847f9e7d2baa202',
  configValue: 0x41edd800,
};

export const REQUEST_WORDS = [
  'abi', 'mode', 'delay_us', 'deadline_ms', 'program', 'program_bytes', 'link',
  'lock', 'unlock', 'handler', 'tick', 'buffer', 'buffer_bytes',
] as const;
export const RESULT_WORDS = [
  'calls', 'status', 'stock_reload', 'stock_control', 'running_count', 'written_count',
  'loop_reads', 'stock_counts', 'stopped_count', 'boot_first', 'boot_counts', 'delay_counts',
  'restored_count', 'started_ms', 'ended_ms', 'sectors', 'loaded', 'loaded_crc32', 'sector_reads',
] as const;
export type RequestWord = (typeof REQUEST_WORDS)[number];
export type ResultWord = (typeof RESULT_WORDS)[number];
export type BridgeResult = Record<ResultWord, number>;
export const Mode = { none: 0, timer: 1, bridge: 2 } as const;
const SIGNED: readonly ResultWord[] = ['status', 'loaded'];

// ── the image ───────────────────────────────────────────────────────────────

export const DEFAULT_BRIDGE_IMAGE = join(dirname(fileURLToPath(import.meta.url)), 'bridge-ram-test', 'image.bin');

export interface BridgeImage {
  path: string;
  bytes: Uint8Array;
  sha256: string;
  entry: number;
  relocations: number[];
  /** Bytes the image itself changes when it runs (its .bss), skipped when an earlier run is recognised. */
  mutable?: { offset: number; bytes: number };
}

/** image.bin and the package.json next to it (upstream card_bridge_ram_test_build format). */
export function loadBridgeImage(path: string): BridgeImage {
  const bytes = new Uint8Array(readFileSync(path));
  const pkg = JSON.parse(readFileSync(join(dirname(path), 'package.json'), 'utf8')) as Record<string, unknown>;
  const digest = sha256(bytes);
  if (pkg.firmware_id !== 'xt1-552') throw new Error(`bridge image is for ${String(pkg.firmware_id)}, not xt1-552`);
  if (digest !== pkg.sha256 || bytes.length !== pkg.bytes) throw new Error(`${path}: sha256/size differ from its package.json`);
  if (digest !== BRIDGE.image.sha256)
    throw new Error(`${path}: sha256 ${digest} is not the reviewed bridge image ${BRIDGE.image.sha256}`);
  const entry = Number(pkg.entry);
  const relocations = (pkg.relocations as number[]).map(Number);
  if (relocations.length !== BRIDGE.image.relocations) throw new Error(`expected ${BRIDGE.image.relocations} relocations, got ${relocations.length}`);
  if (entry !== 32 || Number(pkg.bootstrap_bytes) !== 32) throw new Error('unexpected entry or bootstrap size');
  for (const o of relocations) {
    if (o % 4 || o < 32 || o + 4 > bytes.length) throw new Error(`relocation at ${o} is out of the image`);
    const v = u32(bytes, o);
    if (v >= bytes.length) throw new Error(`relocation at ${o} holds ${hex(v)}, outside the image`);
  }
  return { path, bytes, sha256: digest, entry, relocations };
}

/** The image, linked at 0, as it must read at base (upstream builder.relocate). */
export function relocate(image: BridgeImage, base: number): Uint8Array {
  const out = image.bytes.slice();
  const v = new DataView(out.buffer);
  for (const o of image.relocations) v.setUint32(o, (u32(image.bytes, o) + base) >>> 0, true);
  return out;
}

export interface Placement {
  base: number;
  entry: number;
  request: number;
  result: number;
  buffer: number;
  /** Everything the test uses: image, request, buffer and one cache line. */
  footprint: Range;
  /** The only range the host writes: image and request block. */
  hostWrites: Range;
  /** Image bytes rounded up to a cache line (the first CACHE op). */
  codeBytes: number;
}

export function placement(image: BridgeImage, base: number = BRIDGE.base): Placement {
  const align = (n: number) => (n + BRIDGE.cacheLine - 1) & ~(BRIDGE.cacheLine - 1);
  const codeBytes = align(image.bytes.length);
  const requestBytes = 4 * (REQUEST_WORDS.length + RESULT_WORDS.length + 2 + 128) + 512;
  if (codeBytes !== BRIDGE.requestOffset) throw new Error(`request offset ${hex(codeBytes)} is not ${hex(BRIDGE.requestOffset)}`);
  if (align(codeBytes + requestBytes) !== BRIDGE.bufferOffset) throw new Error('buffer offset differs from upstream');
  const footprint = { address: base, size: BRIDGE.bufferOffset + BRIDGE.bufferBytes + BRIDGE.cacheLine };
  const main = XT1.provenRam.find((r) => r.name === 'main');
  if (!main || !contains(main, footprint)) throw new Error(`bridge footprint ${hex(base)}+${hex(footprint.size)} is outside the proven 'main' RAM`);
  return {
    base,
    entry: base + image.entry,
    request: base + BRIDGE.requestOffset,
    result: base + BRIDGE.requestOffset + 4 * REQUEST_WORDS.length,
    buffer: base + BRIDGE.bufferOffset,
    footprint,
    hostWrites: { address: base, size: BRIDGE.bufferOffset },
    codeBytes,
  };
}

// ── reads ───────────────────────────────────────────────────────────────────

const serialWords = { address: BRIDGE.identify + 20, size: 20 };
const plain = (a: number): number => (a >= XT1.uncachedAlias && a < 0x80000000 ? a - XT1.uncachedAlias : a);

/** Upstream's read allowlist: DRAM except the card serial, or a 4-byte read of a listed register. */
export function bridgeReadAllowed(address: number, size: number): boolean {
  if (size < 1) return false;
  if (address >= 0x00100000 && address + size <= 0x80000000)
    return !overlaps({ address: plain(address), size }, serialWords);
  return size === 4 && (address === BRIDGE.tick || (Object.values(BRIDGE.registers) as number[]).includes(address));
}

export class Reader {
  readonly memory: Memory;
  constructor(memory: Memory) {
    this.memory = memory;
  }
  async read(address: number, size: number): Promise<Uint8Array> {
    if (!bridgeReadAllowed(address, size)) throw new Error(`${hex(address)}+${size} is not on the bridge read allowlist`);
    return this.memory.read(address, size);
  }
  async word(address: number): Promise<number> {
    return u32(await this.read(address, 4), 0);
  }
  async half(address: number): Promise<number> {
    const b = await this.read(address, 2);
    return b[0] | (b[1] << 8);
  }
}

// ── session guard ───────────────────────────────────────────────────────────

export const BATTERY = 'retirer la batterie';
export const POWER_CYCLE = "éteindre puis rallumer l'appareil, le pont est dans un état non stock";

/**
 * Once a Research gets no answer, the USB state is unknown and the stub may
 * still be running: from then on nothing more is sent (upstream does the same).
 * The relay close is let through; it ends the browser session.
 */
export class HaltingSession implements CameraSession {
  readonly inner: CameraSession;
  halted: string | null = null;
  constructor(inner: CameraSession) {
    this.inner = inner;
  }
  get kind(): string {
    return this.inner.kind;
  }
  private gate(): void {
    if (this.halted) throw new Error(`nothing sent after a Research without answer (${this.halted}): ${BATTERY}`);
  }
  async readPacket(address: number, length: number): Promise<Uint8Array> {
    this.gate();
    return this.inner.readPacket(address, length);
  }
  async writePacket(address: number, data: Uint8Array): Promise<void> {
    this.gate();
    return this.inner.writePacket(address, data);
  }
  async research(tag: number): Promise<{ ok: boolean; detail: string }> {
    this.gate();
    try {
      return await this.inner.research(tag);
    } catch (error) {
      this.halted = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }
  async readConfigByte(offset: number): Promise<number> {
    this.gate();
    return this.inner.readConfigByte(offset);
  }
  async writeConfigByte(offset: number, value: number): Promise<void> {
    this.gate();
    return this.inner.writeConfigByte(offset, value);
  }
  close(): Promise<void> {
    return this.inner.close();
  }
}

// ── context ─────────────────────────────────────────────────────────────────

export interface BridgeContext {
  memory: Memory;
  log: StageLog;
  logDir: string;
  layout?: StubLayout;
  progress?: (line: string) => void;
  /** The mod image the CLI was given, if any: its journal must show no upload over the bridge RAM. */
  modImage?: ModImage;
  /** Milliseconds, monotonic. Tests drive time through these two. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const clockOf = (ctx: BridgeContext) => ctx.clock ?? (() => performance.now());
const sleepOf = (ctx: BridgeContext) => ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

/** Memory on a HaltingSession: the one passed in when the CLI already wrapped it. */
export function guarded(ctx: BridgeContext): { memory: Memory; session: HaltingSession } {
  if (ctx.memory.session instanceof HaltingSession) return { memory: ctx.memory, session: ctx.memory.session };
  const session = new HaltingSession(ctx.memory.session);
  return { memory: new Memory(session), session };
}

/** withDebug, except that nothing is sent once the session halted. */
export async function withBridgeDebug<T>(ctx: BridgeContext, session: HaltingSession, body: () => Promise<T>): Promise<T> {
  const restore = await ensureDebug(session, ctx.log.trace);
  try {
    return await body();
  } finally {
    if (!session.halted) await restore();
    else ctx.log.trace('debug-flag-not-restored', { reason: session.halted });
  }
}

export class StopError extends Error {
  result: Record<string, unknown>;
  constructor(message: string, result: Record<string, unknown>) {
    super(message);
    this.result = result;
  }
}

// ── facts (shared by both stages) ───────────────────────────────────────────

export interface FactRow {
  fact: string;
  expected: string | number | boolean;
  read: string | number | boolean;
  match: boolean;
  /** A mismatch stops the stage. */
  stops: boolean;
}

export interface RamFacts {
  startRoutineSha256: string;
  programSha256: string;
  lockSha256: string;
  configPointer: number;
  link: number;
  linkSha256: string;
  identify: Record<string, number>;
  sectors: number;
}

export async function readRamFacts(r: Reader, note: (f: Partial<RamFacts>) => void): Promise<RamFacts> {
  const f: Partial<RamFacts> = {};
  f.startRoutineSha256 = sha256(await r.read(BRIDGE.startRoutine.address, BRIDGE.startRoutine.size));
  note(f);
  f.programSha256 = sha256(await r.read(BRIDGE.program.address, BRIDGE.program.size));
  f.lockSha256 = sha256(await r.read(BRIDGE.lock.address, BRIDGE.lock.size));
  f.configPointer = await r.word(BRIDGE.configPointer);
  f.link = (f.configPointer + BRIDGE.linkOffset) >>> 0;
  note(f);
  f.linkSha256 = bridgeReadAllowed(f.link, BRIDGE.linkSize) ? sha256(await r.read(f.link, BRIDGE.linkSize)) : 'not read: pointer outside DRAM';
  f.identify = {};
  for (const w of BRIDGE.identifyWords) f.identify[String(w)] = await r.half(BRIDGE.identify + 2 * w);
  f.sectors = (f.identify['60'] | (f.identify['61'] << 16)) >>> 0;
  note(f);
  return f as RamFacts;
}

export function ramRows(f: RamFacts, ref: BridgeReference): FactRow[] {
  const row = (fact: string, expected: FactRow['expected'], read: FactRow['read'], stops = true): FactRow => ({ fact, expected, read, match: expected === read, stops });
  return [
    row('stock start routine sha256', ref.startRoutine, f.startRoutineSha256),
    row('bridge program sha256', ref.program, f.programSha256),
    row('SATA lock sha256', ref.lock, f.lockSha256),
    row('configuration pointer', hex(ref.configValue), hex(f.configPointer)),
    row('link values sha256', ref.link, f.linkSha256),
    row('IDENTIFY ready bit (word 149 bit 0)', 1, f.identify['149'] & 1, false),
  ];
}

export interface Registers {
  divider: number;
  reset: number;
  presence: number;
  timerReload: number;
  timerControl: number;
}

export async function readRegisters(r: Reader): Promise<Registers> {
  const out: Record<string, number> = {};
  for (const [name, address] of Object.entries(BRIDGE.registers)) out[name] = await r.word(address);
  return out as unknown as Registers;
}

export function registerRows(v: Registers): FactRow[] {
  const row = (fact: string, expected: number, read: number, stops: boolean): FactRow => ({ fact, expected: hex(expected), read: hex(read), match: expected === read, stops });
  return [
    row('clock divider (bits 0-2)', 0, v.divider & BRIDGE.dividerMask, false),
    row('bridge reset released (GPIO2.9)', 1, (v.reset >>> BRIDGE.resetPin) & 1, false),
    row('SD card present (presence bit 1 low)', BRIDGE.presenceInserted, v.presence & BRIDGE.presenceMask, true),
    row('kernel timer reload, low byte', BRIDGE.timerReloadLow, v.timerReload & 0xff, true),
    row('kernel timer control', BRIDGE.timerControl, v.timerControl, true),
  ];
}

export const hexRegisters = (v: Registers) => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, hex(x)]));

export function stopOn(rows: FactRow[], what: string, result: Record<string, unknown>): void {
  const bad = rows.filter((r) => r.stops && !r.match);
  if (bad.length) throw new StopError(`${what}: ${bad.map((r) => `${r.fact} reads ${r.read}, expected ${r.expected}`).join('; ')}`, result);
}

export async function tickRate(r: Reader, ctx: BridgeContext, seconds: number): Promise<{ first: number; last: number; ticks: number; seconds: number; hz: number }> {
  const clock = clockOf(ctx);
  const t0 = clock();
  const first = await r.word(BRIDGE.tick);
  const t1 = clock();
  await sleepOf(ctx)(seconds * 1000);
  const t2 = clock();
  const last = await r.word(BRIDGE.tick);
  const t3 = clock();
  const elapsed = ((t2 + t3) / 2 - (t0 + t1) / 2) / 1000;
  const ticks = (last - first) >>> 0;
  return { first, last, ticks, seconds: elapsed, hz: ticks / elapsed };
}

// ── bridge-facts ────────────────────────────────────────────────────────────

export interface FactsOptions {
  tickSeconds: number;
  reference?: BridgeReference;
}

export async function bridgeFacts(ctx: BridgeContext, opts: FactsOptions): Promise<Record<string, unknown>> {
  const { memory, session } = guarded(ctx);
  const reader = new Reader(memory);
  const ref = opts.reference ?? STOCK_REFERENCE;
  const result: Record<string, unknown> = { writes: 'none (only the debug byte 247, restored)' };
  return withBridgeDebug(ctx, session, async () => {
    const ram = await readRamFacts(reader, (f) => Object.assign(result, { ram: { ...f } }));
    const rows = ramRows(ram, ref);
    result.ram = { ...ram, configPointer: hex(ram.configPointer), link: hex(ram.link) };
    result.facts = rows;
    // Upstream stops before any register when the code is not stock.
    stopOn(rows, 'not stock 5.52', result);
    const regs = await readRegisters(reader);
    result.registers = hexRegisters(regs);
    rows.push(...registerRows(regs));
    stopOn(rows, 'bridge facts differ', result);
    ctx.progress?.(`kernel tick: waiting ${opts.tickSeconds} s`);
    const tick = await tickRate(reader, ctx, opts.tickSeconds);
    result.tick = { ...tick, first: hex(tick.first), last: hex(tick.last) };
    rows.push({ fact: 'kernel tick (Hz, 990-1010)', expected: '990-1010', read: Number(tick.hz.toFixed(3)), match: tick.hz >= 990 && tick.hz <= 1010, stops: true });
    stopOn(rows, 'kernel tick out of range', result);
    result.packetsRead = memory.packetsRead;
    result.verdict = rows.every((r) => r.match) ? 'all facts match' : 'stop facts match; see the non-blocking rows';
    return result;
  });
}

// ── bridge-test ─────────────────────────────────────────────────────────────

export interface TestOptions {
  yes: boolean;
  image: BridgeImage;
  stockState: boolean;
  reference?: BridgeReference;
  base?: number;
}

export function judgeTimer(r: BridgeResult): { ratio: number; delaySeconds: number; ratioOk: boolean; delayOk: boolean; match: boolean } {
  const ratio = r.stock_counts / Math.max(r.boot_counts, 1);
  const delaySeconds = r.delay_counts / BRIDGE.bootCountsPerSecond;
  const ratioOk = Math.abs(ratio / BRIDGE.timerRatio - 1) <= BRIDGE.tolerance;
  const rel = delaySeconds / (BRIDGE.delayUs / 1e6) - 1;
  const delayOk = rel >= 0 && rel <= BRIDGE.tolerance;
  return { ratio, delaySeconds, ratioOk, delayOk, match: r.status === 0 && ratioOk && delayOk };
}

export function requestBytes(words: Record<RequestWord, number>): Uint8Array {
  const out = new Uint8Array(4 * REQUEST_WORDS.length);
  const v = new DataView(out.buffer);
  REQUEST_WORDS.forEach((name, i) => v.setUint32(4 * i, words[name] >>> 0, true));
  return out;
}

export function parseResult(bytes: Uint8Array): BridgeResult {
  const out = {} as BridgeResult;
  RESULT_WORDS.forEach((name, i) => {
    const w = u32(bytes, 4 * i);
    out[name] = SIGNED.includes(name) ? w | 0 : w;
  });
  return out;
}

/** The region must hold nothing (all 0x00 / all 0xFF) or an earlier bridge-test image. */
export async function checkRegion(ctx: BridgeContext, memory: Memory, p: Pick<Placement, "base" | "buffer" | "footprint" | "hostWrites">, placed: Uint8Array, bufferBytes: number = BRIDGE.bufferBytes, m?: BridgeImage['mutable']): Promise<Record<string, unknown>> {
  const journalFile = join(ctx.logDir, 'journal.json');
  if (existsSync(journalFile)) {
    const j = JSON.parse(readFileSync(journalFile, 'utf8')) as { imageSha256?: string; upload?: { regions: { address: string }[] } };
    const hit = j.upload?.regions.find((r) => contains(p.footprint, { address: Number(r.address), size: 1 }));
    if (hit) throw new Error(`the usbloader journal shows a mod image uploaded at ${hit.address}, inside the bridge RAM: battery pull, then journal --clear`);
  }
  if (ctx.modImage) {
    const j = readJournal(ctx.logDir, ctx.modImage.imageSha256);
    if (j.upload && ctx.modImage.regions.some((r) => overlaps(r, p.footprint)))
      throw new Error('the given mod image is uploaded over the bridge RAM: battery pull, then journal --clear');
  }
  const head = await memory.read(p.base, p.hostWrites.size);
  let verdict = verdictOf(head, null);
  const fixed = (b: Uint8Array) => (m ? Uint8Array.from(b, (x, i) => (i >= m.offset && i < m.offset + m.bytes ? 0 : x)) : b);
  const earlier = equalBytes(fixed(head.subarray(0, placed.length)), fixed(placed));
  if (earlier) verdict = 'holds the bridge-test image from an earlier run';
  else if (!verdict.startsWith('untouched')) throw new Error(`bridge RAM ${hex(p.base)}: ${verdict}; a mod or loader is there: refusing`);
  // Sample the buffer: a mod image would show in any packet.
  const packets = Math.ceil(bufferBytes / XT1.maxRead);
  const picks = new Set([0, packets - 1, ...Array.from({ length: Math.floor(packets / 64) }, (_, i) => i * 64)]);
  let bufferVerdict = 'not checked (earlier bridge-test image)';
  if (!earlier) {
    const sample: number[] = [];
    for (const i of [...picks].sort((a, b) => a - b)) {
      const off = i * XT1.maxRead;
      const n = Math.min(XT1.maxRead, bufferBytes - off);
      sample.push(...(await memory.read(p.buffer + off, n)));
    }
    bufferVerdict = verdictOf(new Uint8Array(sample), null);
    if (!bufferVerdict.startsWith('untouched')) throw new Error(`bridge buffer ${hex(p.buffer)}: ${bufferVerdict}: refusing`);
  }
  return { head: verdict, buffer: `${bufferVerdict}, ${picks.size} packets sampled` };
}

export async function bridgeTest(ctx: BridgeContext, opts: TestOptions): Promise<Record<string, unknown>> {
  if (!opts.yes) throw new Error('bridge-test restarts the SD card bridge from RAM: refused without --yes-bridge-test');
  const { memory, session } = guarded(ctx);
  const reader = new Reader(memory);
  const ref = opts.reference ?? STOCK_REFERENCE;
  const layout = ctx.layout ?? DEFAULT_LAYOUT;
  const p = placement(opts.image, opts.base ?? BRIDGE.base);
  const placed = relocate(opts.image, p.base);
  const report: Record<string, unknown> = {
    image: { path: opts.image.path, sha256: opts.image.sha256, placedSha256: sha256(placed), relocations: opts.image.relocations.length },
    placement: { base: hex(p.base), entry: hex(p.entry), request: hex(p.request), buffer: hex(p.buffer), footprintEnd: hex(p.footprint.address + p.footprint.size) },
  };
  const say = (line: string) => ctx.progress?.(line);
  let executed = false;
  try {
    return await withBridgeDebug(ctx, session, async () => {
      // ── read-only checks, before any write ──
      const ram = await readRamFacts(reader, () => {});
      const rows = ramRows(ram, ref);
      const regs = await readRegisters(reader);
      rows.push(...registerRows(regs));
      const slot = await memory.read32(XT1.vtableSlot);
      const handler = await reader.word(BRIDGE.handler);
      rows.push(
        { fact: 'vtable[3] holds the stock pointer', expected: hex(XT1.stockFn), read: hex(slot), match: slot === XT1.stockFn, stops: true },
        { fact: 'IDENTIFY sectors non-zero', expected: true, read: ram.sectors !== 0, match: ram.sectors !== 0, stops: true },
        { fact: 'stock SATA interrupt handler idle', expected: hex(0), read: hex(handler), match: handler === 0, stops: true },
      );
      report.ram = { ...ram, configPointer: hex(ram.configPointer), link: hex(ram.link) };
      report.registers = hexRegisters(regs);
      report.facts = rows;
      report.stockSectors = ram.sectors;
      stopOn(rows, 'pre-checks failed, nothing written', report);
      report.region = await checkRegion(ctx, memory, p, placed);

      // ── writes: image, then each request ──
      memory.allow({ address: p.hostWrites.address, size: p.hostWrites.size, why: 'bridge-test image and request' });
      allowScratch(memory, layout);
      say(`bridge-test: image ${placed.length} bytes at ${hex(p.base)}`);
      await memory.writeVerified(p.base, placed);
      await memory.writeVerified(p.request, new Uint8Array(4 * (REQUEST_WORDS.length + RESULT_WORDS.length)));

      const values: Record<RequestWord, number> = {
        abi: 1, mode: Mode.none, delay_us: 0, deadline_ms: BRIDGE.deadlineMs,
        program: BRIDGE.program.address, program_bytes: BRIDGE.program.size, link: ram.link,
        lock: BRIDGE.lock.address, unlock: BRIDGE.unlock, handler: BRIDGE.handler, tick: BRIDGE.tick,
        buffer: p.buffer, buffer_bytes: BRIDGE.bufferBytes,
      };
      const runs: Record<string, unknown>[] = [];
      report.runs = runs;
      let calls = 0;
      const clock = clockOf(ctx);
      const run = async (mode: number, delayUs: number): Promise<BridgeResult> => {
        await memory.writeVerified(p.request, requestBytes({ ...values, mode, delay_us: delayUs }));
        const ops: StubOp[] = [];
        if (calls === 0) ops.push({ kind: Op.cache, a: p.base, b: p.codeBytes, c: 0, note: 'clean+invalidate D, invalidate I over the bridge image' });
        ops.push({ kind: Op.call, a: p.entry, b: p.request, c: 0, note: `ram_test_entry(request) mode ${mode}` });
        ops.push({ kind: Op.write, a: p.request, b: 0, c: 0, note: 'request.abi = 0: a replayed Research runs nothing' });
        for (const op of ops)
          if (op.kind === Op.call && op.a !== p.entry) throw new Error(`refusing CALL ${hex(op.a)}`);
        const began = clock();
        executed = true;
        const stub: StubRun = await runStub(memory, layout, ops, ctx.log.trace);
        const ms = clock() - began;
        if (!stub.ran || stub.status !== 0) throw new StopError(`stub: ${stub.statusText}${stub.failedOp ? ` at ${stub.failedOp}` : ''}`, report);
        const abi = await memory.read32(p.request);
        const result = parseResult(await memory.read(p.result, 4 * RESULT_WORDS.length));
        calls++;
        runs.push({ mode: Object.keys(Mode)[mode], call: calls, callMs: Math.round(ms), abiAfter: abi, result });
        if (abi !== 0) throw new StopError(`request.abi reads ${abi} after the run, not 0`, report);
        if (result.calls !== calls) throw new StopError(`result.calls is ${result.calls}, expected ${calls}: the result is not from this request`, report);
        return result;
      };

      const none = await run(Mode.none, 0);
      if (none.status !== 0) throw new StopError(`the empty call returned ${none.status}`, report);
      const timers: ReturnType<typeof judgeTimer>[] = [];
      report.timer = timers;
      for (let i = 0; i < BRIDGE.timerCalls; i++) {
        const r = await run(Mode.timer, BRIDGE.delayUs);
        const j = judgeTimer(r);
        timers.push(j);
        say(`timer ${i + 1}/${BRIDGE.timerCalls}: ratio ${j.ratio.toFixed(3)}, delay ${(j.delaySeconds * 1000).toFixed(3)} ms ${j.match ? 'ok' : 'FAIL'}`);
        if (!j.match)
          throw new StopError(`timer call ${i + 1}: ${r.status !== 0 ? `status ${r.status}` : !j.ratioOk ? `ratio ${j.ratio.toFixed(3)} outside 16 +/-10%` : `delay ${(j.delaySeconds * 1000).toFixed(3)} ms, expected 4..4.4 ms`}`, report);
      }

      const b = await run(Mode.bridge, 0);
      const bridge = {
        status: b.status,
        startedMs: b.started_ms,
        endedMs: b.ended_ms,
        sectors: b.sectors,
        sectorsMatch: b.sectors === ram.sectors,
        sectorReads: b.sector_reads,
        loaded: b.loaded,
        loadedCrc32: hex(b.loaded_crc32),
        expected: { bytes: BRIDGE.file.bytes, crc32: hex(BRIDGE.file.crc32) },
      };
      report.bridge = bridge;
      say(`bridge: status ${b.status}, started in ${b.started_ms} ms, ${b.sectors} sectors, loaded ${b.loaded}`);
      if (b.status !== 0) throw new StopError(`the bridge test returned ${b.status}`, report);
      if (!bridge.sectorsMatch) throw new StopError(`the bridge reports ${b.sectors} sectors, stock ${ram.sectors}`, report);
      if (b.loaded === BRIDGE.loadedNoFile) report.outcome = `no ${BRIDGE.file.name}: bridge start and FAT root directory measured (valid result, option B)`;
      else if (b.loaded === BRIDGE.file.bytes && b.loaded_crc32 === BRIDGE.file.crc32) report.outcome = `${BRIDGE.file.name} loaded, CRC-32 ${hex(b.loaded_crc32)} matches (valid result, option A)`;
      else throw new StopError(`${BRIDGE.file.name} did not load correctly: ${b.loaded} bytes, CRC-32 ${hex(b.loaded_crc32)}`, report);

      // ── after: kernel tick, stock driver ──
      const tick = await tickRate(reader, ctx, 1);
      report.tickAfter = { ...tick, first: hex(tick.first), last: hex(tick.last) };
      if (tick.ticks < 900 || tick.ticks > 1500) throw new StopError(`the kernel tick did not resume: ${tick.ticks} in about 1 s`, report);
      if (opts.stockState) {
        // With 1 (already running) stock's start routine only asks the bridge for its status.
        const stub = await runStub(memory, layout, [{ kind: Op.call, a: BRIDGE.startRoutine.address, b: 1, c: 0, note: 'stock bridge start routine(1): status query' }], ctx.log.trace);
        if (!stub.ran || stub.status !== 0) throw new StopError(`stock-state stub: ${stub.statusText}`, report);
        report.stockState = { status: hex(stub.result.lastResult), ok: stub.result.lastResult === 0 };
        if (stub.result.lastResult !== 0) throw new StopError(`stock's driver no longer reaches the bridge: ${hex(stub.result.lastResult)}`, report);
      } else report.stockState = 'not asked (--stock-state)';
      report.packetsRead = memory.packetsRead;
      report.packetsWritten = memory.packetsWritten;
      return report;
    });
  } catch (error) {
    if (session.halted) {
      report.halted = session.halted;
      const e = new StopError(`Research without answer: nothing more was sent, vtable[3] and byte 247 not restored: ${BATTERY}`, report);
      say(e.message);
      throw e;
    }
    if (error instanceof StopError) throw error;
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { result: report });
  } finally {
    report.packetsRead = memory.packetsRead;
    report.packetsWritten = memory.packetsWritten;
    if (executed && !session.halted) {
      report.message = POWER_CYCLE;
      say(POWER_CYCLE);
    } else if (session.halted) report.message = BATTERY;
  }
}
