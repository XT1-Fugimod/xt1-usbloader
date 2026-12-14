// Simulated X-T1 diagnostic session. It models what the host can observe:
// sparse DRAM with the +0x40000000 uncached alias, stock firmware units,
// vtable[3], the debug flag gate on memory commands, the 248/256-byte packet
// limits and Research(0x10) calling whatever vtable[3] holds. It cannot run
// ARM code: when vtable[3] points at the usbloader stub it interprets the
// parameter block with the stub's semantics; any other pointer "freezes".
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CameraSession } from './session.ts';
import { OP_SIZE, PARAM_HEADER, PARAM_MAGIC, STUB_CODE } from './stub.ts';
import type { StockBlock } from './stock.ts';
import { XT1 } from './xt1.ts';
import { hex } from './util.ts';

const PAGE = 0x1000;

export interface SimCall {
  fn: string;
  args: string[];
  result: string;
}

export interface SimState {
  debugFlag: number;
  frozen: string | null;
  calls: SimCall[];
  researchCount: number;
  cacheOps: number;
  irqMasked: boolean;
  /** Coalesced [start, end) ranges written by the host, cached addresses. */
  written: [number, number][];
}

export type CallHandler = (sim: SimCamera, fn: number, r0: number, r1: number, r2: number) => number;

export class SimCamera implements CameraSession {
  readonly kind = 'sim';
  private pages = new Map<number, Uint8Array>();
  private stock: StockBlock[];
  state: SimState = { debugFlag: 0, frozen: null, calls: [], researchCount: 0, cacheOps: 0, irqMasked: false, written: [] };
  onCall: CallHandler;

  constructor(stock: StockBlock[], onCall?: CallHandler) {
    this.stock = stock;
    this.onCall = onCall ?? (() => 0);
    this.poke32(XT1.vtableSlot, XT1.stockFn);
  }

  static normalize(address: number): number {
    const a = address >>> 0;
    return a >= XT1.uncachedAlias && a < 0x80000000 ? a - XT1.uncachedAlias : a;
  }

  private page(base: number): Uint8Array {
    let p = this.pages.get(base);
    if (!p) {
      p = new Uint8Array(PAGE).fill(0xff);
      for (const b of this.stock) {
        const lo = Math.max(base, b.address);
        const hi = Math.min(base + PAGE, b.address + b.size);
        if (lo < hi) p.set(b.bytes.subarray(lo - b.address, hi - b.address), lo - base);
      }
      this.pages.set(base, p);
    }
    return p;
  }

  peek(address: number, length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; ) {
      const a = SimCamera.normalize(address + i);
      const base = a - (a % PAGE);
      const n = Math.min(length - i, base + PAGE - a);
      out.set(this.page(base).subarray(a - base, a - base + n), i);
      i += n;
    }
    return out;
  }

  poke(address: number, data: Uint8Array): void {
    for (let i = 0; i < data.length; ) {
      const a = SimCamera.normalize(address + i);
      const base = a - (a % PAGE);
      const n = Math.min(data.length - i, base + PAGE - a);
      this.page(base).set(data.subarray(i, i + n), a - base);
      i += n;
    }
  }

  peek32(address: number): number {
    const b = this.peek(address, 4);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }

  poke32(address: number, value: number): void {
    this.poke(address, new Uint8Array([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24]));
  }

  private alive(): void {
    if (this.state.frozen) throw new Error(`USB transfer timed out (simulated camera frozen: ${this.state.frozen})`);
  }

  private memoryGate(): void {
    this.alive();
    if (this.state.debugFlag !== 1) throw new Error('device error: memory command refused (debug flag off)');
  }

  async readPacket(address: number, length: number): Promise<Uint8Array> {
    this.memoryGate();
    if (length < 1 || length > XT1.maxRead) throw new Error(`readSinglePacket of ${length} bytes exceeds the 248-byte limit`);
    return this.peek(address, length);
  }

  async writePacket(address: number, data: Uint8Array): Promise<void> {
    this.memoryGate();
    if (data.length < 1 || data.length > XT1.maxWrite) throw new Error(`writeSinglePacket of ${data.length} bytes`);
    this.poke(address, data);
    this.noteWrite(SimCamera.normalize(address), data.length);
  }

  private noteWrite(start: number, size: number): void {
    const w = this.state.written;
    const last = w[w.length - 1];
    if (last && last[1] === start) last[1] += size;
    else w.push([start, start + size]);
  }

  async readConfigByte(offset: number): Promise<number> {
    this.alive();
    return offset === XT1.debugOffset ? this.state.debugFlag : 0;
  }

  async writeConfigByte(offset: number, value: number): Promise<void> {
    this.alive();
    if (offset !== XT1.debugOffset) throw new Error(`simulated camera: config offset ${offset} not modelled`);
    this.state.debugFlag = value;
  }

  async research(tag: number): Promise<{ ok: boolean; detail: string }> {
    this.alive();
    this.state.researchCount++;
    if (tag !== XT1.researchTag) return { ok: true, detail: `tag ${hex(tag)}: stock reply` };
    const target = this.peek32(XT1.vtableSlot);
    if (target === XT1.stockFn) return { ok: true, detail: 'stock handler' };
    const code = this.peek(target, STUB_CODE.length * 4);
    const isStub = STUB_CODE.every((w, i) => (code[i * 4] | (code[i * 4 + 1] << 8) | (code[i * 4 + 2] << 16) | (code[i * 4 + 3] << 24)) >>> 0 === w);
    if (!isStub) {
      this.state.frozen = `vtable[3] -> ${hex(target)} is not the usbloader stub`;
      this.alive();
    }
    this.interpret(target + STUB_CODE.length * 4);
    return { ok: true, detail: 'stub executed (simulated)' };
  }

  /** stub.S, op by op. */
  private interpret(literals: number): void {
    const param = this.peek32(literals);
    const sig = this.peek32(literals + 4);
    const sigValue = this.peek32(literals + 8);
    const magic = this.peek32(literals + 12);
    const finish = (status: number) => {
      this.poke32(param + 8, status);
      this.state.irqMasked = false;
      this.poke32(sig, sigValue);
      this.poke32(sig + 4, status);
    };
    if (this.peek32(param) !== magic || magic !== PARAM_MAGIC) return finish(9);
    this.poke32(param + 8, 0);
    this.poke32(param + 12, 0);
    const count = this.peek32(param + 4);
    for (let i = 0; i < count; i++) {
      const o = param + PARAM_HEADER + i * OP_SIZE;
      const kind = this.peek32(o);
      const a = this.peek32(o + 4);
      const b = this.peek32(o + 8);
      const c = this.peek32(o + 12);
      switch (kind & 0xff) {
        case 1: {
          const v = this.peek32(a);
          if (v !== b) {
            this.poke32(param + 24, v);
            this.poke32(param + 20, i);
            return finish(1);
          }
          break;
        }
        case 2:
          this.poke32(a, b);
          this.state.cacheOps++;
          break;
        case 3:
          this.state.cacheOps++;
          break;
        case 4: {
          const r = this.onCall(this, a, b, c, kind >>> 8) >>> 0;
          this.state.calls.push({ fn: hex(a), args: [hex(b), hex(c), hex(kind >>> 8)], result: hex(r) });
          if (this.state.frozen) this.alive();
          this.poke32(param + 16, r);
          break;
        }
        case 5:
          this.state.irqMasked = true;
          break;
        case 6:
          this.state.irqMasked = false;
          break;
        default:
          this.poke32(param + 20, i);
          return finish(2);
      }
      this.poke32(param + 12, i + 1);
    }
    this.poke32(param + 20, count);
    finish(0);
  }

  async close(): Promise<void> {}

  /** Battery pull: DRAM back to stock, debug flag off. */
  batteryPull(): void {
    this.pages.clear();
    this.state = { debugFlag: 0, frozen: null, calls: [], researchCount: 0, cacheOps: 0, irqMasked: false, written: [] };
    this.poke32(XT1.vtableSlot, XT1.stockFn);
  }

  save(dir: string): void {
    mkdirSync(dir, { recursive: true });
    const bases = [...this.pages.keys()].sort((x, y) => x - y);
    const blob = new Uint8Array(bases.length * PAGE);
    bases.forEach((b, i) => blob.set(this.pages.get(b) as Uint8Array, i * PAGE));
    writeFileSync(join(dir, 'pages.bin'), blob);
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ pages: bases.map(hex), state: this.state }, null, 1));
  }

  load(dir: string): boolean {
    const statePath = join(dir, 'state.json');
    if (!existsSync(statePath)) return false;
    const saved = JSON.parse(readFileSync(statePath, 'utf8')) as { pages: string[]; state: SimState };
    const blob = new Uint8Array(readFileSync(join(dir, 'pages.bin')));
    this.pages.clear();
    saved.pages.forEach((h, i) => this.pages.set(parseInt(h, 16), blob.slice(i * PAGE, (i + 1) * PAGE)));
    this.state = saved.state;
    return true;
  }
}

/**
 * Call model for an x70view image: x70mod_run_boot_range returns its record
 * count; x70mod_init_early_call zeroes the spill ranges listed in the image,
 * as x70mod_clear_spill_bss does. Everything else returns 0.
 */
export function imageCallModel(init: { earlyCall: number; runBootRange: number }, spill: { start: number; end: number }[]): CallHandler {
  return (sim, fn, r0, r1) => {
    if (fn === init.runBootRange) return (r1 - r0) / 16;
    if (fn === init.earlyCall) {
      for (const s of spill) sim.poke(s.start, new Uint8Array(s.end - s.start));
      return 0;
    }
    return 0;
  };
}
