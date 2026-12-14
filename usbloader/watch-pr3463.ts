// The 'pr3463' watch set: the read-only checks the maintainer of
// justjake/x70view#3463 (X-T1 USB RAM installer facts) asked for, on a stock
// X-T1 5.52 in REC with debug mode. Firmware-only: nothing comes from mods.elf.
// Every address below is from a disassembly of xt1-552 (kernel0 0x40000,
// kernel1 0xd0000, main), noted next to it. DRAM is read through the uncached
// alias (+0x40000000). The kernel object roots live in the 0xfff00xxx block
// (like the tick word), so they are read 4 bytes at a time.
import { hex, u32 } from './util.ts';

/** xt1-552 facts, each with the code that proves it. */
export const PR3463_FIRMWARE = {
  /**
   * Cross-core submit semaphores. main 0x8878cc/0x8878e4 (worker init) create
   * 0xb3 with the number of core-0 worker slots and 0xb4 with the core-1 count
   * (count loop 0x887818..0x8878ac over slot+4); the stock slots hold 2 and 3.
   * submit 0x887b88 / range sync 0x8879b4 wait on them (moveq/movne r0).
   */
  semaphores: [
    { id: 0xb3, core: 0, count: 2 },
    { id: 0xb4, core: 1, count: 3 },
  ],
  /** Owner core (1 or 2) by id-1: main create 0x9088ac/0x90894c `str sl, [0xc5f38c, (id-1) lsl #2]`. */
  semaphoreOwners: 0x40c5f38c,
  /**
   * Per-core kernel object roots: kernel0 sees core k at 0xfff00320 + (k-1)*0x84
   * (semaphore lookup 0x47738: `add r4, r4, r4, lsl #5`, then [r4,#0x50] = count,
   * [r4,#0x4c] = table, entry = table + (id-1)*16); kernel1 keeps its own copy
   * at 0xfff00920 (0xd7700, same code). +0x44: task table, task count,
   * semaphore table, semaphore count.
   */
  kernelViews: [
    { name: 'k0', base: 0xfff00320 },
    { name: 'k1', base: 0xfff00920 },
  ],
  coreStride: 0x84,
  rootsOffset: 0x44,
  /**
   * Static semaphore tables of each kernel (create = API slot +0x64:
   * kernel0 0x4d370, kernel1 0xdd334). Control block 16 bytes: wait-queue
   * head, tail (both = itself when empty), config pointer, available count.
   * Config 16 bytes: attribute 0, initial, maximum, 1 = created.
   */
  semControl: [0x40058b50 /* kernel0 0x4d3d8 movw/movt */, 0x400e8b30 /* kernel1 0xdd39c */],
  semConfig: [0x4005bc10 /* kernel0 0x4d38c */, 0x400ebbf0 /* kernel1 0xdd350 */],
  /**
   * Cross-core worker slots: 5 x 20 bytes. +0 task id (0x5a..0x5e), +4 core,
   * +8 cleared on release, +0xc state (0 free, 1 submitted, 2 done), +0x10 the
   * submitting task (0x887c40). 14 movw/movt + 3 literal (slot+4) references,
   * all in main 0x8876e8..0x887eac; static data holds the task/core pairs.
   */
  workerSlots: 0x40b6cc30,
  workerSlotCount: 5,
  workerSlotBytes: 0x14,
  /**
   * UI block (base 0xc3ad20 + 0xbd6c.., e.g. 0x825530): ui_mode 0xc46a8c,
   * +4, +8, pending_mode 0xc46a98 (82 loads, 44 stores of modes 3..0xf; 0 =
   * none), input_pending byte 0xc46ab0.
   */
  uiBlock: 0x40c46a8c,
  uiBlockBytes: 0x28,
  /** system_mode (base 0xc32bc4 + 0x58, 18 loads). */
  systemMode: 0x40c32c1c,
  /**
   * MOVDC module data (section anchor 0x16562d4, 1296 base loads in
   * 0x132d538..0x1347038). Task 0x132d848 receives on mailbox 0x30 and indexes
   * the 16-state vector 0x14714ac with [anchor+0x18]; X70 1.10: task 0x131dc30,
   * mailbox 0x30, state 0x1625f5c (anchor 0x1625f40 + 0x1c), vector 0x1451798.
   * +0x18 has 28 stores / 92 loads (X70 state: 28 / 108); +0x1c is a frame-pool
   * pointer (4 loads, 0x13421bc `ldr ip, [anchor, #0x1c]`, + 0x96000 steps).
   */
  movdc: 0x416562d4,
  movdcBytes: 0x30,
  movdcState: 0x18,
  movdcNext: 0x1c,
  /**
   * Display bank 0xc62efc: 2 instances x 0x58 (open 0x8a885c, close 0x8a847c,
   * `mla r4, #0x58, r0, 0xc62efc`; same code shape as X70 0xccbaa0).
   * +0x54 byte: open count; +0x14: interrupt handle from 0x8a6750 (handler
   * 0x8aa660 for instance 1, 0x8aa64c for instance 0). PR "lcd_init" 0xc62fa8 =
   * instance 1 +0x54, "lcd_irq" 0xc62f68 = instance 1 +0x14: data, not code.
   */
  displayBank: 0x40c62efc,
  displayInstanceBytes: 0x58,
  displayOpen: 0x54,
  displayIrq: 0x14,
  /** AV / LCD words (base 0xbec1a8: +0x10 lcd 63 loads, +0x2c av 69 loads; X70 0xc6430c same offsets). */
  avLcd: 0x40bec1a8,
  avLcdBytes: 0x30,
  lcd: 0x10,
  av: 0x2c,
} as const;

const F = PR3463_FIRMWARE;
const ALIAS = 0x40000000;
/** X-T1 DRAM is 1 GiB: a derived pointer must stay inside it. */
const DRAM_BYTES = 0x40000000;

export interface Pr3463Range {
  name: string;
  address: number;
  size: number;
  source: string;
}

export interface Pr3463Plan {
  ranges: Pr3463Range[];
  fields: Map<string, number>;
  missing: string[];
}

const rootName = (view: string, core: number, word: number) => `roots-${view}-core${core}+${(F.rootsOffset + 4 * word).toString(16)}`;
const firstId = F.semaphores[0].id;
const SEM_SPAN = F.semaphores.length * 16;

export function pr3463Plan(): Pr3463Plan {
  const ranges: Pr3463Range[] = [];
  const fw = (name: string, address: number, size: number) => ranges.push({ name, address, size, source: 'firmware' });
  fw('sem-owners', F.semaphoreOwners + (firstId - 1) * 4, 4 * F.semaphores.length);
  // 4-byte reads only in the 0xfff00xxx block.
  for (const v of F.kernelViews)
    for (const core of [0, 1]) for (let w = 0; w < 4; w++) fw(rootName(v.name, core, w), v.base + core * F.coreStride + F.rootsOffset + 4 * w, 4);
  F.semControl.forEach((t, k) => fw(`sem-control-k${k}`, t + (firstId - 1) * 16, SEM_SPAN));
  F.semConfig.forEach((t, k) => fw(`sem-config-k${k}`, t + (firstId - 1) * 16, SEM_SPAN));
  fw('worker-slots', F.workerSlots, F.workerSlotCount * F.workerSlotBytes);
  fw('ui-block', F.uiBlock, F.uiBlockBytes);
  fw('system-mode', F.systemMode, 4);
  fw('movdc', F.movdc, F.movdcBytes);
  fw('display-bank', F.displayBank, 2 * F.displayInstanceBytes);
  fw('av-lcd', F.avLcd, F.avLcdBytes);
  return { ranges, fields: new Map(), missing: [] };
}

export interface Pr3463Bytes {
  name: string;
  address: number;
  bytes: Uint8Array;
}

function word(ranges: Pr3463Bytes[], name: string, offset = 0): number | null {
  const r = ranges.find((x) => x.name === name);
  return r && offset + 4 <= r.bytes.length ? u32(r.bytes, offset) : null;
}

/** Uncached alias of a pointer that stays in DRAM, else null (never follow into MMIO). */
export function dramPointer(pointer: number | null, size: number): number | null {
  if (pointer === null || pointer % 4) return null;
  if (pointer >>> 30 > 1) return null;
  const physical = pointer & 0x3fffffff;
  if (physical === 0 || physical + size > DRAM_BYTES) return null;
  return (physical | ALIAS) >>> 0;
}

/** Owner and live roots: the control block each semaphore id points to, or null. */
export function derivedControl(ranges: Pr3463Bytes[], id: number, index: number): number | null {
  const owner = word(ranges, 'sem-owners', 4 * index);
  if (owner !== 1 && owner !== 2) return null;
  const table = word(ranges, rootName('k0', owner - 1, 2));
  const count = word(ranges, rootName('k0', owner - 1, 3));
  if (table === null || count === null || id > count || count > 1024) return null;
  return dramPointer(table + (id - 1) * 16, 16);
}

/** Extra reads that depend on the first ones: each live control block and the config it points to. */
export function pr3463Followups(ranges: Pr3463Bytes[]): { name: string; address: number; size: number }[] {
  const out: { name: string; address: number; size: number }[] = [];
  F.semaphores.forEach((s, i) => {
    const control = derivedControl(ranges, s.id, i);
    if (control !== null) out.push({ name: `live-control-${s.id.toString(16)}`, address: control, size: 16 });
  });
  return out;
}

export function pr3463ConfigFollowups(ranges: Pr3463Bytes[]): { name: string; address: number; size: number }[] {
  const out: { name: string; address: number; size: number }[] = [];
  for (const s of F.semaphores) {
    const config = dramPointer(word(ranges, `live-control-${s.id.toString(16)}`, 8), 16);
    if (config !== null) out.push({ name: `live-config-${s.id.toString(16)}`, address: config, size: 16 });
  }
  return out;
}

const same = (a: number | null, b: number) => a !== null && (a & 0x3fffffff) === (b & 0x3fffffff);

export interface SemaphoreDecoded {
  id: string;
  expected_count: number;
  owner: number | null;
  roots: { table: string | null; count: number | null };
  roots_k1: { table: string | null; count: number | null };
  static_control: string | null;
  live_control: string | null;
  /** Live root table + (id-1)*16 is this kernel's static table entry. */
  derived_matches_static: boolean | null;
  head: string | null;
  tail: string | null;
  config_pointer: string | null;
  available: number | null;
  config: number[] | null;
  /** Wait queue empty (head = tail = itself). */
  queue_empty: boolean | null;
  /** config (0, n, n, 1) with n the expected count. */
  config_ok: boolean | null;
  /** Busy worker slots on this semaphore's core. */
  busy_slots: number;
  /** available + busy slots = expected count. */
  balanced: boolean | null;
}

export interface SlotDecoded {
  index: number;
  task: string;
  core: number;
  word8: number;
  state: number;
  submitter: string;
}

export interface Pr3463Decoded {
  semaphores: SemaphoreDecoded[];
  slots: SlotDecoded[];
  ui_mode: number | null;
  pending_mode: number | null;
  input_pending: number | null;
  system_mode: number | null;
  movdc_state_16562ec: number | null;
  movdc_next_16562f0: string | null;
  display: { instance: number; open: number | null; irq_handle: string | null }[];
  lcd_init_c62fa8: number | null;
  lcd_irq_c62f68: string | null;
  lcd_bec1b8: number | null;
  av_bec1d4: number | null;
  /** Stock idle REC as the X70 tools expect it (IDLE_REC_STATE), ignoring lcd_irq's value. */
  idle_rec: boolean | null;
}

const hx = (v: number | null) => (v === null ? null : hex(v));

export function decodePr3463(ranges: Pr3463Bytes[]): Pr3463Decoded {
  const slotRange = ranges.find((r) => r.name === 'worker-slots');
  const slots: SlotDecoded[] = [];
  if (slotRange)
    for (let i = 0; i < F.workerSlotCount; i++) {
      const o = i * F.workerSlotBytes;
      slots.push({
        index: i,
        task: hex(u32(slotRange.bytes, o)),
        core: u32(slotRange.bytes, o + 4),
        word8: u32(slotRange.bytes, o + 8),
        state: u32(slotRange.bytes, o + 12),
        submitter: hex(u32(slotRange.bytes, o + 16)),
      });
    }
  const semaphores = F.semaphores.map((s, i): SemaphoreDecoded => {
    const owner = word(ranges, 'sem-owners', 4 * i);
    const k = owner === 1 || owner === 2 ? owner - 1 : null;
    const staticControl = k === null ? null : (F.semControl[k] + (s.id - 1) * 16) >>> 0;
    const live = derivedControl(ranges, s.id, i);
    const name = `live-control-${s.id.toString(16)}`;
    // The live block when the roots led to one, else this kernel's static entry.
    const control = ranges.find((r) => r.name === name) ? name : null;
    const at = (o: number) =>
      control ? word(ranges, name, o) : k === null ? null : word(ranges, `sem-control-k${k}`, (s.id - firstId) * 16 + o);
    const cfgLive = ranges.find((r) => r.name === `live-config-${s.id.toString(16)}`);
    const cfg = cfgLive
      ? [0, 4, 8, 12].map((o) => u32(cfgLive.bytes, o))
      : k === null
        ? null
        : [0, 4, 8, 12].map((o) => word(ranges, `sem-config-k${k}`, (s.id - firstId) * 16 + o) as number);
    const head = at(0);
    const tail = at(4);
    const available = at(12);
    const self = live ?? staticControl;
    const busy = slots.filter((x) => x.core === s.core && x.state !== 0).length;
    return {
      id: hex(s.id),
      expected_count: s.count,
      owner,
      roots: { table: hx(k === null ? null : word(ranges, rootName('k0', k, 2))), count: k === null ? null : word(ranges, rootName('k0', k, 3)) },
      roots_k1: { table: hx(k === null ? null : word(ranges, rootName('k1', k, 2))), count: k === null ? null : word(ranges, rootName('k1', k, 3)) },
      static_control: hx(staticControl),
      live_control: hx(live),
      derived_matches_static: live === null || staticControl === null ? null : same(live, staticControl),
      head: hx(head),
      tail: hx(tail),
      config_pointer: hx(at(8)),
      available,
      config: cfg,
      queue_empty: self === null || head === null || tail === null ? null : same(head, self) && same(tail, self),
      config_ok: cfg === null ? null : cfg[0] === 0 && cfg[1] === s.count && cfg[2] === s.count && cfg[3] === 1,
      busy_slots: busy,
      balanced: available === null || !slotRange ? null : available + busy === s.count,
    };
  });
  const ui = (o: number) => word(ranges, 'ui-block', o);
  const inputRange = ranges.find((r) => r.name === 'ui-block');
  const bank = ranges.find((r) => r.name === 'display-bank');
  const display = [0, 1].map((instance) => {
    const o = instance * F.displayInstanceBytes;
    return {
      instance,
      open: bank ? bank.bytes[o + F.displayOpen] : null,
      irq_handle: bank ? hex(u32(bank.bytes, o + F.displayIrq)) : null,
    };
  });
  const lcdInit = display[1].open;
  const lcdIrq = bank ? u32(bank.bytes, F.displayInstanceBytes + F.displayIrq) : null;
  const uiMode = ui(0);
  const systemMode = word(ranges, 'system-mode');
  const movdcState = word(ranges, 'movdc', F.movdcState);
  const lcd = word(ranges, 'av-lcd', F.lcd);
  const av = word(ranges, 'av-lcd', F.av);
  const values = [uiMode, systemMode, movdcState, av, lcd, lcdInit, lcdIrq];
  return {
    semaphores,
    slots,
    ui_mode: uiMode,
    pending_mode: ui(0x0c),
    input_pending: inputRange ? inputRange.bytes[0xc46ab0 - 0xc46a8c] : null,
    system_mode: systemMode,
    movdc_state_16562ec: movdcState,
    movdc_next_16562f0: hx(word(ranges, 'movdc', F.movdcNext)),
    display,
    lcd_init_c62fa8: lcdInit,
    lcd_irq_c62f68: hx(lcdIrq),
    lcd_bec1b8: lcd,
    av_bec1d4: av,
    idle_rec: values.some((v) => v === null)
      ? null
      : uiMode === 3 && systemMode === 1 && movdcState === 4 && av === 0 && lcd === 0 && lcdInit === 1 && lcdIrq !== 0,
  };
}

const n = (v: number | boolean | null) => (v === null ? '?' : String(v));
const flag = (v: boolean | null, ok: string, bad: string) => (v === null ? '?' : v ? ok : bad);

/** One line: semaphores, slots, modes, movdc, lcd. */
export function pr3463Line(d: Pr3463Decoded): string {
  const sems = d.semaphores
    .map((s) => `${s.id.replace(/^0x0+/, '0x')}:own${n(s.owner)} avail=${n(s.available)}/${s.expected_count} cfg=${s.config ? s.config.join(',') : '?'} ${flag(s.queue_empty, 'q-empty', 'Q-WAIT')} ${flag(s.derived_matches_static, 'tbl-ok', 'TBL-DIFF')}${s.balanced === false ? ' UNBALANCED' : ''}`)
    .join(' ');
  const slots = d.slots.map((s) => `${s.task.replace(/^0x0+/, '')}/c${s.core}${s.state ? `:s${s.state}` : ''}`).join(',');
  return [
    `sem ${sems}`,
    `slots ${slots || '?'}`,
    `ui=${n(d.ui_mode)} pend=${n(d.pending_mode)} sys=${n(d.system_mode)}`,
    `movdc ec=${n(d.movdc_state_16562ec)} f0=${d.movdc_next_16562f0 ?? '?'}`,
    `lcd_init=${n(d.lcd_init_c62fa8)} lcd_irq=${d.lcd_irq_c62f68 ?? '?'} lcd=${n(d.lcd_bec1b8)} av=${n(d.av_bec1d4)}`,
  ].join(' | ') + ` | ${d.idle_rec === null ? '?' : d.idle_rec ? 'IDLE-REC ok' : 'not idle REC'}`;
}
