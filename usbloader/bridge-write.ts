// bridge-write: one SD card sector written through the card bridge, from RAM
// (justjake/x70view#4140's FM_CardBridge_write; no camera had written through
// it). The image is bridge-write-test/write_test.c; it runs through the
// proven stub like bridge-test, under stock's SATA host lock.
//
// The sector: the last one before the first partition, which no file system
// uses (the card's own MBR says where that is; a GPT card, or one whose gap is
// empty, is refused). Order of calls:
//
//   NONE                     the call path;
//   READ                     bridge start, MBR, the target and its CRC-32: no write;
//   WRITE (--yes-sd-write)   the same, then pattern, read back, original back, read back;
//   READ                     the target holds the original again;
//   RESTORE                  only if WRITE stopped after writing: the original
//                            kept in RAM goes back.
//
// Without --yes-sd-write it stops after the first READ.
// Host-tool data only: none of these addresses goes into emulated peripherals.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BATTERY, BRIDGE, checkRegion, guarded, hexRegisters, POWER_CYCLE, ramRows, readRamFacts, readRegisters, Reader,
  registerRows, relocate, StopError, stopOn, tickRate, withBridgeDebug, type BridgeContext, type BridgeImage,
  type BridgeReference, STOCK_REFERENCE,
} from './bridge.ts';
import { allowScratch, runStub, type StubRun } from './session.ts';
import { DEFAULT_LAYOUT, Op, type StubOp } from './stub.ts';
import { XT1 } from './xt1.ts';
import { contains, hex, sha256, u32 } from './util.ts';

export const DEFAULT_WRITE_IMAGE = join(dirname(fileURLToPath(import.meta.url)), 'bridge-write-test', 'image.bin');

export const WRITE = {
  abi: 0x57540001,
  key: 0x46574b31,
  base: BRIDGE.base,
  bufferBytes: 0x1000,
  deadlineMs: 8000,
  cacheLine: 32,
} as const;

export const WRITE_REQUEST_WORDS = [
  'abi', 'mode', 'deadline_ms', 'program', 'program_bytes', 'link', 'lock', 'unlock', 'handler', 'tick',
  'buffer', 'buffer_bytes', 'key', 'expect_target', 'expect_crc32',
] as const;
export const WRITE_RESULT_WORDS = [
  'calls', 'status', 'step', 'started_ms', 'ended_ms', 'sectors', 'mbr_signature', 'first_type', 'first_start',
  'target', 'original_crc32', 'pattern_crc32', 'readback_crc32', 'restored_crc32', 'write_ms', 'restore_ms',
  'sector_reads', 'sector_writes',
] as const;
export type WriteRequestWord = (typeof WRITE_REQUEST_WORDS)[number];
export type WriteResultWord = (typeof WRITE_RESULT_WORDS)[number];
export type WriteResult = Record<WriteResultWord, number>;
export const WriteMode = { none: 0, read: 1, write: 2, restore: 3 } as const;
export const STEPS = ['none', 'start', 'mbr', 'original', 'pattern', 'readback', 'restore', 'restored', 'done'] as const;
/** write_test.c's codes, then the driver's. */
export const STATUS: Record<number, string> = {
  0: 'done', [-1]: 'no card', [-2]: 'host', [-3]: 'command', [-4]: 'upload', [-5]: 'register', [-6]: 'start',
  [-7]: 'identify', [-8]: 'status query', [-100]: 'request', [-101]: 'timer not stock', [-103]: 'deadline',
  [-104]: 'stock SATA busy', [-110]: 'no MBR', [-111]: 'no unused sector before the first partition',
  [-112]: 'target or original differ from READ', [-113]: 'read failed', [-114]: 'write failed',
  [-115]: 'pattern did not read back', [-116]: 'restore write failed', [-117]: 'restored sector differs',
};
/** Steps at which the target may hold the pattern. */
const WRITTEN_STEPS = new Set([4, 5, 6, 7]);

export function loadWriteImage(path: string): BridgeImage {
  const bytes = new Uint8Array(readFileSync(path));
  const pkg = JSON.parse(readFileSync(join(dirname(path), 'package.json'), 'utf8')) as Record<string, unknown>;
  const digest = sha256(bytes);
  if (pkg.firmware_id !== 'xt1-552') throw new Error(`write image is for ${String(pkg.firmware_id)}, not xt1-552`);
  if (digest !== pkg.sha256 || bytes.length !== pkg.bytes) throw new Error(`${path}: sha256/size differ from its package.json`);
  const entry = Number(pkg.entry);
  const relocations = (pkg.relocations as number[]).map(Number);
  if (entry !== 32 || Number(pkg.bootstrap_bytes) !== 32) throw new Error('unexpected entry or bootstrap size');
  for (const o of relocations) {
    if (o % 4 || o < 32 || o + 4 > bytes.length) throw new Error(`relocation at ${o} is out of the image`);
    if (u32(bytes, o) >= bytes.length) throw new Error(`relocation at ${o} points outside the image`);
  }
  const mutable = pkg.mutable as { offset: number; bytes: number } | undefined;
  if (!mutable || mutable.offset < 32 || mutable.offset + mutable.bytes !== bytes.length) throw new Error('package.json has no valid mutable (.bss) range');
  return { path, bytes, sha256: digest, entry, relocations, mutable };
}

export interface WritePlacement {
  base: number;
  entry: number;
  request: number;
  result: number;
  buffer: number;
  footprint: { address: number; size: number };
  hostWrites: { address: number; size: number };
  codeBytes: number;
}

export function writePlacement(image: BridgeImage, base: number = WRITE.base): WritePlacement {
  const align = (n: number) => (n + WRITE.cacheLine - 1) & ~(WRITE.cacheLine - 1);
  const codeBytes = align(image.bytes.length);
  // struct request: request words, result words, stack, begin_tick, identify[256].
  const requestBytes = 4 * (WRITE_REQUEST_WORDS.length + WRITE_RESULT_WORDS.length + 2) + 512;
  const bufferOffset = align(codeBytes + requestBytes);
  const footprint = { address: base, size: bufferOffset + WRITE.bufferBytes + WRITE.cacheLine };
  const main = XT1.provenRam.find((r) => r.name === 'main');
  if (!main || !contains(main, footprint)) throw new Error(`write test footprint ${hex(base)}+${hex(footprint.size)} is outside the proven 'main' RAM`);
  return {
    base,
    entry: base + image.entry,
    request: base + codeBytes,
    result: base + codeBytes + 4 * WRITE_REQUEST_WORDS.length,
    buffer: base + bufferOffset,
    footprint,
    hostWrites: { address: base, size: bufferOffset },
    codeBytes,
  };
}

export function writeRequestBytes(words: Record<WriteRequestWord, number>): Uint8Array {
  const out = new Uint8Array(4 * WRITE_REQUEST_WORDS.length);
  const v = new DataView(out.buffer);
  WRITE_REQUEST_WORDS.forEach((name, i) => v.setUint32(4 * i, words[name] >>> 0, true));
  return out;
}

export function parseWriteResult(bytes: Uint8Array): WriteResult {
  const out = {} as WriteResult;
  WRITE_RESULT_WORDS.forEach((name, i) => {
    const w = u32(bytes, 4 * i);
    out[name] = name === 'status' ? w | 0 : w;
  });
  return out;
}

const described = (r: WriteResult) => ({
  ...r,
  status: `${r.status} (${STATUS[r.status] ?? '?'})`,
  step: STEPS[r.step] ?? r.step,
  first_type: hex(r.first_type),
  mbr_signature: hex(r.mbr_signature),
  original_crc32: hex(r.original_crc32),
  pattern_crc32: hex(r.pattern_crc32),
  readback_crc32: hex(r.readback_crc32),
  restored_crc32: hex(r.restored_crc32),
});

export interface WriteOptions {
  /** --yes-bridge-test: the bridge is restarted from RAM. */
  yes: boolean;
  /** --yes-sd-write: one sector is written. Without it the run stops after READ. */
  write: boolean;
  image: BridgeImage;
  stockState: boolean;
  reference?: BridgeReference;
  base?: number;
}

export async function bridgeWrite(ctx: BridgeContext, opts: WriteOptions): Promise<Record<string, unknown>> {
  if (!opts.yes) throw new Error('bridge-write restarts the SD card bridge from RAM: refused without --yes-bridge-test');
  const { memory, session } = guarded(ctx);
  const reader = new Reader(memory);
  const ref = opts.reference ?? STOCK_REFERENCE;
  const layout = ctx.layout ?? DEFAULT_LAYOUT;
  const p = writePlacement(opts.image, opts.base ?? WRITE.base);
  const placed = relocate(opts.image, p.base);
  const report: Record<string, unknown> = {
    image: { path: opts.image.path, sha256: opts.image.sha256, placedSha256: sha256(placed), relocations: opts.image.relocations.length },
    placement: { base: hex(p.base), entry: hex(p.entry), request: hex(p.request), buffer: hex(p.buffer), footprintEnd: hex(p.footprint.address + p.footprint.size) },
    sdWrite: opts.write ? 'asked (--yes-sd-write)' : 'not asked: stops after READ',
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
      stopOn(rows, 'pre-checks failed, nothing written', report);
      report.region = await checkRegion(ctx, memory, p, placed, WRITE.bufferBytes, opts.image.mutable);

      // ── RAM writes: image, then each request ──
      memory.allow({ address: p.hostWrites.address, size: p.hostWrites.size, why: 'bridge-write image and request' });
      allowScratch(memory, layout);
      say(`bridge-write: image ${placed.length} bytes at ${hex(p.base)}`);
      await memory.writeVerified(p.base, placed);
      await memory.writeVerified(p.request, new Uint8Array(4 * (WRITE_REQUEST_WORDS.length + WRITE_RESULT_WORDS.length)));

      const values: Record<WriteRequestWord, number> = {
        abi: WRITE.abi, mode: WriteMode.none, deadline_ms: WRITE.deadlineMs,
        program: BRIDGE.program.address, program_bytes: BRIDGE.program.size, link: ram.link,
        lock: BRIDGE.lock.address, unlock: BRIDGE.unlock, handler: BRIDGE.handler, tick: BRIDGE.tick,
        buffer: p.buffer, buffer_bytes: WRITE.bufferBytes, key: 0, expect_target: 0, expect_crc32: 0,
      };
      const runs: Record<string, unknown>[] = [];
      report.runs = runs;
      let calls = 0;
      const run = async (mode: number, extra: Partial<Record<WriteRequestWord, number>> = {}): Promise<WriteResult> => {
        await memory.writeVerified(p.request, writeRequestBytes({ ...values, ...extra, mode }));
        const ops: StubOp[] = [];
        if (calls === 0) ops.push({ kind: Op.cache, a: p.base, b: p.codeBytes, c: 0, note: 'clean+invalidate D, invalidate I over the write test image' });
        ops.push({ kind: Op.call, a: p.entry, b: p.request, c: 0, note: `ram_test_entry(request) mode ${mode}` });
        ops.push({ kind: Op.write, a: p.request, b: 0, c: 0, note: 'request.abi = 0: a replayed Research runs nothing' });
        for (const op of ops)
          if (op.kind === Op.call && op.a !== p.entry) throw new Error(`refusing CALL ${hex(op.a)}`);
        executed = true;
        const stub: StubRun = await runStub(memory, layout, ops, ctx.log.trace);
        if (!stub.ran || stub.status !== 0) throw new StopError(`stub: ${stub.statusText}${stub.failedOp ? ` at ${stub.failedOp}` : ''}`, report);
        const abi = await memory.read32(p.request);
        const result = parseWriteResult(await memory.read(p.result, 4 * WRITE_RESULT_WORDS.length));
        calls++;
        runs.push({ mode: Object.keys(WriteMode)[mode], call: calls, abiAfter: abi, result: described(result) });
        if (abi !== 0) throw new StopError(`request.abi reads ${abi} after the run, not 0`, report);
        if (result.calls !== calls) throw new StopError(`result.calls is ${result.calls}, expected ${calls}: the result is not from this request`, report);
        say(`${Object.keys(WriteMode)[mode]}: status ${result.status} (${STATUS[result.status] ?? '?'}), step ${STEPS[result.step] ?? result.step}`);
        return result;
      };
      /** The sector the camera read, as it sits in the buffer (512 bytes, 3 packets). */
      const sector = async (offset: number) => memory.read(p.buffer + offset, 512);

      const none = await run(WriteMode.none);
      if (none.status !== 0) throw new StopError(`the empty call returned ${none.status}`, report);

      const before = await run(WriteMode.read);
      report.layout = {
        sectors: before.sectors, sectorsMatch: before.sectors === ram.sectors, mbrSignature: hex(before.mbr_signature),
        firstPartition: { type: hex(before.first_type), start: before.first_start }, target: before.target,
        originalCrc32: hex(before.original_crc32),
      };
      if (before.status !== 0) throw new StopError(`READ returned ${before.status} (${STATUS[before.status] ?? '?'}): nothing written to the card`, report);
      if (before.sectors !== ram.sectors) throw new StopError(`the bridge reports ${before.sectors} sectors, stock ${ram.sectors}: nothing written`, report);
      const original = await sector(512);
      report.original = { sha256: sha256(original), allZero: original.every((b) => b === 0), allFF: original.every((b) => b === 0xff) };
      say(`target sector ${before.target} (first partition at ${before.first_start}), original CRC-32 ${hex(before.original_crc32)}`);
      if (!opts.write) {
        report.outcome = 'READ only (no --yes-sd-write): bridge start, MBR and target measured, nothing written to the card';
        return finish();
      }

      const expect = { key: WRITE.key, expect_target: before.target, expect_crc32: before.original_crc32 };
      say(`writing sector ${before.target}: pattern, read back, original back, read back`);
      const w = await run(WriteMode.write, expect);
      report.write = described(w);
      let restored = w.status === 0;
      if (w.status !== 0 && WRITTEN_STEPS.has(w.step) && !session.halted) {
        say(`WRITE stopped at ${STEPS[w.step]}: putting the original back`);
        const r = await run(WriteMode.restore, expect);
        report.restore = described(r);
        restored = r.status === 0;
      }
      const after = await run(WriteMode.read);
      report.after = { status: after.status, target: after.target, originalCrc32: hex(after.original_crc32), sameAsBefore: after.target === before.target && after.original_crc32 === before.original_crc32 };
      if (w.status !== 0) throw new StopError(`WRITE returned ${w.status} (${STATUS[w.status] ?? '?'}) at ${STEPS[w.step]}; original ${restored ? 'restored' : 'NOT confirmed restored'}`, report);
      if (after.status !== 0 || after.original_crc32 !== before.original_crc32) throw new StopError('the target does not read as before the write', report);
      report.outcome = `sector ${before.target} written and read back (pattern CRC-32 ${hex(w.pattern_crc32)}, ${w.write_ms} ms), original restored (${w.restore_ms} ms) and read again`;
      return finish();

      async function finish(): Promise<Record<string, unknown>> {
        const tick = await tickRate(reader, ctx, 1);
        report.tickAfter = { ...tick, first: hex(tick.first), last: hex(tick.last) };
        if (tick.ticks < 900 || tick.ticks > 1500) throw new StopError(`the kernel tick did not resume: ${tick.ticks} in about 1 s`, report);
        if (opts.stockState) {
          const stub = await runStub(memory, layout, [{ kind: Op.call, a: BRIDGE.startRoutine.address, b: 1, c: 0, note: 'stock bridge start routine(1): status query' }], ctx.log.trace);
          if (!stub.ran || stub.status !== 0) throw new StopError(`stock-state stub: ${stub.statusText}`, report);
          report.stockState = { status: hex(stub.result.lastResult), ok: stub.result.lastResult === 0 };
        } else report.stockState = 'not asked (--stock-state)';
        return report;
      }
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
