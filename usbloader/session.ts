// Camera access: the primitive session, a guarded memory layer, and the
// vtable[3] + Research(0x10) execution of the stub with a finally-restore.
import { XT1 } from './xt1.ts';
import { buildParams, buildStub, describeOp, Op, readParamHeader, StubStatus, type ParamResult, type StubLayout, type StubOp } from './stub.ts';
import { contains, equalBytes, firstDifference, hex, le32, rangeEnd, u32, type Range } from './util.ts';

/** The four ff80 primitives the proven tools use, nothing else. */
export interface CameraSession {
  readonly kind: string;
  /** readSinglePacket. Callers never ask for more than XT1.maxRead bytes. */
  readPacket(address: number, length: number): Promise<Uint8Array>;
  /** writeSinglePacket. Callers never send more than XT1.maxWrite bytes. */
  writePacket(address: number, data: Uint8Array): Promise<void>;
  /** Research(tag) via command 0x00450006. */
  research(tag: number): Promise<{ ok: boolean; detail: string }>;
  readConfigByte(offset: number): Promise<number>;
  writeConfigByte(offset: number, value: number): Promise<void>;
  close(): Promise<void>;
}

export interface Trace {
  (event: string, detail?: Record<string, unknown>): void;
}

export interface AllowedRange extends Range {
  why: string;
}

/**
 * Every read and write goes through here. Reads are cut in packets of at most
 * 248 bytes; writes in chunks of 256 and only inside the ranges the current
 * stage declared (image regions, stub scratch, vtable slot, a hook word in
 * debug-write mode). Anything else throws before touching the camera.
 */
export class Memory {
  readonly session: CameraSession;
  private allowed: AllowedRange[] = [];
  packetsRead = 0;
  packetsWritten = 0;
  bytesRead = 0;
  bytesWritten = 0;

  constructor(session: CameraSession) {
    this.session = session;
  }

  allow(range: AllowedRange): void {
    this.allowed.push(range);
  }

  allowedRanges(): AllowedRange[] {
    return [...this.allowed];
  }

  private check(address: number, size: number): void {
    const r = { address, size };
    if (!this.allowed.some((a) => contains(a, r)))
      throw new Error(`write refused: ${hex(address)}+${size} is outside every allowed range`);
  }

  async read(address: number, size: number, onProgress?: (done: number) => void): Promise<Uint8Array> {
    const out = new Uint8Array(size);
    for (let off = 0; off < size; off += XT1.maxRead) {
      const n = Math.min(XT1.maxRead, size - off);
      const chunk = await this.session.readPacket(address + off, n);
      if (chunk.length !== n) throw new Error(`short read at ${hex(address + off)}: ${chunk.length}/${n}`);
      out.set(chunk, off);
      this.packetsRead++;
      this.bytesRead += n;
      onProgress?.(off + n);
    }
    return out;
  }

  async write(address: number, data: Uint8Array, onProgress?: (done: number) => void): Promise<void> {
    this.check(address, data.length);
    for (let off = 0; off < data.length; off += XT1.maxWrite) {
      const chunk = data.subarray(off, Math.min(off + XT1.maxWrite, data.length));
      await this.session.writePacket(address + off, chunk.slice());
      this.packetsWritten++;
      this.bytesWritten += chunk.length;
      onProgress?.(off + chunk.length);
    }
  }

  async read32(address: number): Promise<number> {
    return u32(await this.read(address, 4), 0);
  }

  async write32(address: number, value: number): Promise<void> {
    await this.write(address, le32(value));
  }

  /** Write, read back, compare. Returns the first differing offset or -1. */
  async writeVerified(address: number, data: Uint8Array): Promise<void> {
    await this.write(address, data);
    const back = await this.read(address, data.length);
    const d = firstDifference(back, data);
    if (d >= 0) throw new Error(`readback differs at ${hex(address + d)}`);
  }
}

/** Set config byte 247 to 1 if needed; returns a restore function for finally. */
export async function ensureDebug(session: CameraSession, trace: Trace): Promise<() => Promise<void>> {
  const before = await session.readConfigByte(XT1.debugOffset);
  trace('debug-flag', { before });
  if (before !== 0) return async () => {};
  await session.writeConfigByte(XT1.debugOffset, 1);
  const after = await session.readConfigByte(XT1.debugOffset);
  if (after !== 1) throw new Error('debug flag did not turn on');
  return async () => {
    await session.writeConfigByte(XT1.debugOffset, 0);
    trace('debug-flag-restored', { value: 0 });
  };
}

export interface StubRun {
  ran: boolean;
  signature: number;
  status: number;
  statusText: string;
  result: ParamResult;
  slotRestored: boolean;
  research: { ok: boolean; detail: string } | null;
  failedOp?: string;
}

export function allowScratch(memory: Memory, layout: StubLayout): void {
  memory.allow({ address: layout.stub, size: XT1.stubCapacity, why: 'stub scratch' });
  memory.allow({ address: layout.param, size: XT1.paramCapacity, why: 'parameter block' });
  memory.allow({ address: layout.signature, size: 8, why: 'signature' });
  memory.allow({ address: XT1.vtableSlot, size: 4, why: 'vtable[3]' });
}

/**
 * Upload the stub and its ops, publish it at vtable[3], fire Research(0x10),
 * and restore vtable[3] in finally whatever happened. Refuses to publish when
 * the slot does not hold the stock pointer.
 */
export async function runStub(memory: Memory, layout: StubLayout, ops: StubOp[], trace: Trace): Promise<StubRun> {
  for (const op of ops)
    if (op.kind === Op.call && (XT1.forbiddenCalls as readonly number[]).includes(op.a >>> 0))
      throw new Error(`refusing to call NAND routine ${hex(op.a)}`);
  const stub = buildStub(layout);
  const params = buildParams(ops);
  if (stub.length > XT1.stubCapacity) throw new Error('stub too large');
  if (params.length > XT1.paramCapacity) throw new Error(`parameter block too large (${params.length} bytes)`);
  await memory.writeVerified(layout.stub, stub);
  await memory.writeVerified(layout.param, params);
  await memory.write(layout.signature, new Uint8Array(8));
  trace('stub-uploaded', { stubBytes: stub.length, paramBytes: params.length, ops: ops.length });

  const slot = await memory.read32(XT1.vtableSlot);
  if (slot !== XT1.stockFn) throw new Error(`vtable[3] holds ${hex(slot)}, not stock ${hex(XT1.stockFn)}: refusing`);
  let research: StubRun['research'] = null;
  let slotRestored = false;
  try {
    await memory.write32(XT1.vtableSlot, layout.stub);
    trace('vtable-hooked', { slot: hex(XT1.vtableSlot), stub: hex(layout.stub) });
    research = await memory.session.research(XT1.researchTag);
    trace('research', research);
  } finally {
    await memory.write32(XT1.vtableSlot, XT1.stockFn);
    slotRestored = (await memory.read32(XT1.vtableSlot)) === XT1.stockFn;
    trace('vtable-restored', { ok: slotRestored });
  }
  if (!slotRestored) throw new Error('vtable[3] readback after restore is not stock');
  const sig = await memory.read(layout.signature, 8);
  const signature = u32(sig, 0);
  const result = readParamHeader(await memory.read(layout.param, 32));
  const ran = signature === layout.signatureValue;
  const status = ran ? u32(sig, 4) : -1;
  const run: StubRun = {
    ran,
    signature,
    status,
    statusText: ran ? (StubStatus[status] ?? `status ${status}`) : 'stub did not run',
    result,
    slotRestored,
    research,
  };
  if (ran && status !== 0 && result.index < ops.length) run.failedOp = describeOp(ops[result.index]);
  trace('stub-result', { ...run, signature: hex(signature) });
  return run;
}

/** Packets a full read of these ranges costs. */
export const packetsFor = (ranges: Range[]): number =>
  ranges.reduce((n, r) => n + Math.ceil(r.size / XT1.maxRead), 0);

export const describeRange = (r: Range): string => `${hex(r.address)}..${hex(rangeEnd(r))}`;

export { equalBytes };
