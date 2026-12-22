// watch: a read-only monitor of the loaded mods (core-1 jobs, still passes,
// effect arena, graphics heap). It samples a fixed list of ranges over one
// camera connection and appends one JSON line per sample. It never writes
// DRAM: the Memory it uses declares no allowed range, so any write throws
// before reaching the camera. Reads go through Memory.read (<= 248 bytes per
// packet). The only camera-side change is the debug flag in configuration
// RAM, which the memory commands need; withDebug restores it like probe does.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ModImage } from './image.ts';
import { ensureDebug } from './session.ts';
import type { Context } from './stages.ts';
import { hex, u32 } from './util.ts';
import { controlsLine, controlsPlan, decodeControls, type ControlsDecoded, type ControlsPlan } from './watch-controls.ts';
import { decodeFocus, focusLine, focusPlan, FOCUS_FIRMWARE, type FocusDecoded, type FocusPlan } from './watch-focus.ts';
import { decodePr3463, pr3463ConfigFollowups, pr3463Followups, pr3463Line, pr3463Plan, type Pr3463Decoded, type Pr3463Plan } from './watch-pr3463.ts';
import { decodePr3463b, pr3463bConfigFollowups, pr3463bLine, pr3463bPlan, pr3463bTaskFollowups, type Pr3463bDecoded, type Pr3463bPlan } from './watch-pr3463b.ts';
import { decodeRaf3607, raf3607Followups, raf3607Line, raf3607Plan } from './watch-raf3607.ts';
import { decodeShutter, shutterLine, shutterPlan, type ShutterDecoded } from './watch-shutter.ts';
import { decodeMatte, groupDescriptor, MATTE_FIRMWARE, MATTE_GROUP, mattePlan, matteLine, type MatteDecoded, type MattePlan } from './watch-matte.ts';

export const WATCH_SETS = ['short', 'full', 'matte', 'focus', 'controls', 'pr3463', 'pr3463b', 'shutter', 'raf3607', 'stack'] as const;
export type WatchSet = (typeof WATCH_SETS)[number];

/** Firmware addresses (xt1-552), the only constants the stage falls back to. */
export const WATCH_FIRMWARE = {
  core1Slots: 0x40b6cc30,
  /** 10 ms kernel tick, MMIO: 4-byte reads only. */
  tick: 0xfff004c4,
  word00d68d74: 0x00d68d74,
  /** Graphics heap list sentinel. */
  graphicsHeap: 0x00c68028,
} as const;

/** Start of the graphics heap: an arena pointer at or above is inside it. */
export const GRAPHICS_HEAP_BASE = 0x42fbc800;
export const HEAP_NODE_BYTES = 32;
export const HEAP_MAX_NODES = 64;
/** Heap links at or above this (MMIO) are not followed. */
const DRAM_END = 0x80000000;
const CORE1_SLOTS = 5;
const CORE1_SLOT_BYTES = 20;
const CORE1_STATE_BYTES = 44;
const CORE1_STATE_FIELDS = ['live', 'started', 'done', 'canceled', 'stalled', 'outstanding', 'nonce', 'abandoned', 'abandoned_at', 'abandons', 'releases'] as const;

/** A field: a symbol of the image, or a fixed offset from the range anchor when the symbol is missing. */
interface FieldSpec {
  symbol: string;
  offset: number;
  size: number;
}

interface RangeSpec {
  name: string;
  /** Image symbol the range starts at. */
  anchor?: string;
  /** Firmware address (only for firmware ranges). */
  firmware?: number;
  size: number;
  fields: FieldSpec[];
  set: WatchSet;
}

const f = (symbol: string, offset: number, size = 4): FieldSpec => ({ symbol, offset, size });
const state = (symbol: string): RangeSpec => ({ name: symbol, anchor: symbol, size: CORE1_STATE_BYTES, fields: [f(symbol, 0, CORE1_STATE_BYTES)], set: 'full' });

/** Offsets and sizes from image img-borders2-la2m1lcm. */
const SPECS: RangeSpec[] = [
  {
    name: 'core1-job',
    anchor: 'slot_owner',
    size: 24,
    fields: [f('slot_owner', 0, 4 * CORE1_SLOTS), f('x70_core1_refused', 0x14), f('x70_still_passes_running', 0x18)],
    set: 'short',
  },
  {
    name: 'still-passes',
    anchor: 'x70_still_arms',
    size: 200,
    fields: [f('x70_still_arms', 0), f('x70_still_runs', 4), f('x70_still_timing', 8)],
    set: 'short',
  },
  {
    name: 'effect-arena',
    anchor: 'x70_effect_arena_returned',
    size: 180,
    fields: [
      f('x70_effect_arena_returned', 0x00),
      f('x70_effect_arena_acquired', 0x04),
      f('x70_effect_arena_failed', 0x10),
      f('x70_effect_arena_releases', 0x14),
      f('x70_effect_arena_refusals', 0x18),
      f('x70_effect_arena_refused_owner', 0x1c),
      f('x70_effect_arena_refused_by', 0x20),
      f('x70_effect_arena_quarantines', 0x24),
      f('x70_grain_field_core1', 0x28, CORE1_STATE_BYTES),
      f('x70_grain_core1', 0x54, CORE1_STATE_BYTES),
      f('FM_CoreRows_core1', 0x88, CORE1_STATE_BYTES),
    ],
    set: 'short',
  },
  { name: 'arena-pointer', anchor: 'x70_effect_arena', size: 4, fields: [f('x70_effect_arena', 0)], set: 'short' },
  { name: 'core1-slots', firmware: WATCH_FIRMWARE.core1Slots, size: CORE1_SLOTS * CORE1_SLOT_BYTES, fields: [], set: 'short' },
  { name: 'tick', firmware: WATCH_FIRMWARE.tick, size: 4, fields: [], set: 'short' },
  state('clarity_analysis_core1'),
  state('x70_still_fused_core1'),
  state('halation_core1'),
  state('halation_composite_core1'),
  { name: 'word-00d68d74', firmware: WATCH_FIRMWARE.word00d68d74, size: 4, fields: [], set: 'full' },
];

export interface WatchRange {
  name: string;
  address: number;
  size: number;
  /** 'elf', 'elf+offset' or 'firmware'. */
  source: string;
}

export interface WatchPlan {
  set: WatchSet;
  ranges: WatchRange[];
  /** Resolved field addresses, by symbol name. */
  fields: Map<string, number>;
  heap: boolean;
  missing: string[];
  /** Set 'matte': its own ranges (watch-matte.ts). */
  matte?: MattePlan;
  /** Set 'focus': its own ranges (watch-focus.ts). */
  focus?: FocusPlan;
  /** Set 'controls': its own ranges (watch-controls.ts). */
  controls?: ControlsPlan;
  /** Set 'pr3463': stock firmware words only (watch-pr3463.ts). */
  pr3463?: Pr3463Plan;
  /** Set 'pr3463b': stock firmware words only (watch-pr3463b.ts). */
  pr3463b?: Pr3463bPlan;
  /** Set 'shutter': GPIO inputs, lens and readiness words (watch-shutter.ts). */
  shutter?: true;
  /** Set 'raf3607': #3607's last RAF preview request (watch-raf3607.ts). */
  raf3607?: true;
}

/** Ranges may grow to cover their fields' symbols, up to this span. */
const MAX_SPAN = 4 * 248;

/** Resolve the ranges from the image's mods.elf symbols, so a rebuilt image keeps working. */
export function watchPlan(image: Pick<ModImage, 'symbols'> & Partial<Pick<ModImage, 'regions' | 'hooks'>>, set: WatchSet): WatchPlan {
  const ranges: WatchRange[] = [];
  const fields = new Map<string, number>();
  const missing: string[] = [];
  if (set === 'pr3463') {
    const pr3463 = pr3463Plan();
    const tick = SPECS.find((s) => s.name === 'tick') as RangeSpec;
    return {
      set,
      ranges: [...pr3463.ranges, { name: 'tick', address: tick.firmware as number, size: tick.size, source: 'firmware' }],
      fields: pr3463.fields,
      heap: false,
      missing: pr3463.missing,
      pr3463,
    };
  }
  if (set === 'pr3463b' || set === 'shutter' || set === 'raf3607') {
    // Firmware words only, read only; nothing comes from mods.elf.
    const own = set === 'pr3463b' ? pr3463bPlan() : set === 'shutter' ? shutterPlan() : raf3607Plan();
    const tick = SPECS.find((s) => s.name === 'tick') as RangeSpec;
    return {
      set,
      ranges: [...own.ranges, { name: 'tick', address: tick.firmware as number, size: tick.size, source: 'firmware' }],
      fields: own.fields,
      heap: false,
      missing: own.missing,
      ...(set === 'pr3463b' ? { pr3463b: own as Pr3463bPlan } : set === 'shutter' ? { shutter: true as const } : { raf3607: true as const }),
    };
  }
  if (set === 'controls') {
    const controls = controlsPlan(image);
    const tick = SPECS.find((s) => s.name === 'tick') as RangeSpec;
    return {
      set,
      ranges: [...controls.ranges, { name: 'tick', address: tick.firmware as number, size: tick.size, source: 'firmware' }],
      fields: controls.fields,
      heap: false,
      missing: controls.missing,
      controls,
    };
  }
  if (set === 'stack') {
    // focus-stacking's USB status (focus_stacking.c), read only.
    const tick = SPECS.find((s) => s.name === 'tick') as RangeSpec;
    const out: WatchRange[] = [];
    const miss: string[] = [];
    for (const [sym, size] of [
      ['focus_stacking_status', 0xc0], ['FocusStacking_scaleCounts', 0x20],
      ['FM_focusStacking_enabled', 4], ['FocusStacking_auto', 4], ['FocusStacking_autoRuns', 4],
      ['FocusStacking_unanswered', 4], ['FocusStacking_unopened', 4],
      ['FM_focusBkt_stop', 4], ['FM_focusBkt_seen', 4], ['FM_focusBkt_held', 4], ['FM_focusBkt_after', 4],
      ['FM_PlaybackEdit_seenCount', 4], ['FM_PlaybackEdit_seen', 0x180],
    ] as const) {
      const a = image.symbols.get(sym);
      if (a === undefined) miss.push(sym);
      else out.push({ name: sym, address: a, size, source: 'elf' });
    }
    // Stock picture record +0x1c8: RESIZE output width, height, stride (xt1-552 overlay49, read only).
    out.push({ name: 'picture-record-1c8', address: 0x018ec288, size: 8, source: 'firmware' });
    out.push({ name: 'tick', address: tick.firmware as number, size: tick.size, source: 'firmware' });
    return { set, ranges: out, fields: new Map(), heap: false, missing: miss };
  }
  if (set === 'focus') {
    const focus = focusPlan(image);
    const tick = SPECS.find((s) => s.name === 'tick') as RangeSpec;
    return {
      set,
      ranges: [...focus.ranges, { name: 'tick', address: tick.firmware as number, size: tick.size, source: 'firmware' }],
      fields: focus.fields,
      heap: false,
      missing: focus.missing,
      focus,
    };
  }
  if (set === 'matte') {
    const matte = mattePlan(image);
    const tick = SPECS.find((s) => s.name === 'tick') as RangeSpec;
    return {
      set,
      ranges: [...matte.ranges, { name: 'tick', address: tick.firmware as number, size: tick.size, source: 'firmware' }],
      fields: matte.fields,
      heap: false,
      missing: matte.missing,
      matte,
    };
  }
  for (const spec of SPECS) {
    if (set === 'short' && spec.set !== 'short') continue;
    if (spec.firmware !== undefined) {
      ranges.push({ name: spec.name, address: spec.firmware, size: spec.size, source: 'firmware' });
      continue;
    }
    const anchor = spec.anchor ? image.symbols.get(spec.anchor) : undefined;
    if (anchor === undefined) {
      missing.push(spec.anchor ?? spec.name);
      continue;
    }
    let end = anchor + spec.size;
    let fromOffset = false;
    const own: [FieldSpec, number][] = [];
    for (const field of spec.fields) {
      const sym = image.symbols.get(field.symbol);
      if (sym === undefined) fromOffset = true;
      const at = sym ?? anchor + field.offset;
      if (at >= anchor && at + field.size - anchor <= MAX_SPAN) {
        end = Math.max(end, at + field.size);
        own.push([field, at]);
      } else {
        // Moved away from the anchor in a rebuilt image: its own small range.
        ranges.push({ name: field.symbol, address: at, size: field.size, source: 'elf' });
        fields.set(field.symbol, at);
      }
    }
    for (const [field, at] of own) fields.set(field.symbol, at);
    ranges.push({ name: spec.name, address: anchor, size: end - anchor, source: fromOffset ? 'elf+offset' : 'elf' });
  }
  return { set, ranges, fields, heap: set === 'full', missing };
}

// ── decoding ───────────────────────────────────────────────────────────────

export interface RangeBytes {
  name: string;
  address: number;
  bytes: Uint8Array;
}

export interface HeapNode {
  address: number;
  next: number;
  base: number;
  size: number;
  free: boolean;
}

export interface HeapWalk {
  nodes: HeapNode[];
  /** Why the walk stopped: back at the sentinel, null link, loop or cap. */
  end: 'sentinel' | 'null' | 'loop' | 'cap' | 'bad-link';
  freeBytes: number;
  largestFree: number;
  raw: string[];
}

export interface Sample {
  n: number;
  at: string;
  ms: number;
  ranges: RangeBytes[];
  heap?: HeapWalk;
}

function wordAt(ranges: RangeBytes[], address: number | undefined): number | null {
  if (address === undefined) return null;
  for (const r of ranges)
    if (address >= r.address && address + 4 <= r.address + r.bytes.length) return u32(r.bytes, address - r.address);
  return null;
}

function core1State(ranges: RangeBytes[], address: number | undefined): Record<string, number> | null {
  if (address === undefined) return null;
  const out: Record<string, number> = {};
  for (let i = 0; i < CORE1_STATE_FIELDS.length; i++) {
    const v = wordAt(ranges, address + i * 4);
    if (v === null) return null;
    out[CORE1_STATE_FIELDS[i]] = v;
  }
  return out;
}

export interface Decoded {
  passes_running: number | null;
  runs: number | null;
  arms: number | null;
  core1_refused: number | null;
  slot_owner: string[];
  arena: Record<string, number | null>;
  arena_pointer: string | null;
  arena_in_graphics_heap: boolean | null;
  core1_slots: { index: number; channel: number; core: number; result: number; kind: number; selector: string }[];
  busy_slots: number[];
  tick: number | null;
  tick_delta: number | null;
  core1_states: Record<string, Record<string, number> | null>;
  word_00d68d74?: string | null;
  graphics_free_bytes?: number;
  graphics_largest_free?: number;
  graphics_nodes?: number;
  graphics_walk_end?: string;
  matte?: MatteDecoded;
  focus?: FocusDecoded;
  controls?: ControlsDecoded;
  pr3463?: Pr3463Decoded;
  pr3463b?: Pr3463bDecoded;
  shutter?: ShutterDecoded;
  raf3607?: ReturnType<typeof decodeRaf3607>;
}

const ARENA = ['returned', 'acquired', 'failed', 'releases', 'refusals', 'refused_owner', 'refused_by', 'quarantines'] as const;
const STATES = ['x70_grain_field_core1', 'x70_grain_core1', 'FM_CoreRows_core1', 'clarity_analysis_core1', 'x70_still_fused_core1', 'halation_core1', 'halation_composite_core1'];

export function decodeSample(plan: WatchPlan, sample: Sample, previousTick: number | null): Decoded {
  const r = sample.ranges;
  if (plan.matte || plan.focus || plan.controls || plan.pr3463 || plan.pr3463b || plan.shutter || plan.raf3607) {
    const tickRange = r.find((x) => x.name === 'tick');
    const tick = tickRange ? u32(tickRange.bytes, 0) : null;
    return {
      passes_running: null,
      runs: null,
      arms: null,
      core1_refused: null,
      slot_owner: [],
      arena: {},
      arena_pointer: null,
      arena_in_graphics_heap: null,
      core1_slots: [],
      busy_slots: [],
      tick,
      tick_delta: tick !== null && previousTick !== null ? (tick - previousTick) >>> 0 : null,
      core1_states: {},
      ...(plan.matte ? { matte: decodeMatte(plan.matte, r) } : {}),
      ...(plan.focus ? { focus: decodeFocus(plan.focus, r) } : {}),
      ...(plan.controls ? { controls: decodeControls(plan.controls, r) } : {}),
      ...(plan.pr3463 ? { pr3463: decodePr3463(r) } : {}),
      ...(plan.pr3463b ? { pr3463b: decodePr3463b(r) } : {}),
      ...(plan.shutter ? { shutter: decodeShutter(r) } : {}),
      ...(plan.raf3607 ? { raf3607: decodeRaf3607(r) } : {}),
    };
  }
  const field = (s: string) => wordAt(r, plan.fields.get(s));
  const arena: Record<string, number | null> = {};
  for (const k of ARENA) arena[k] = field(`x70_effect_arena_${k}`);
  const pointer = field('x70_effect_arena');
  const slotOwner: string[] = [];
  const owner = plan.fields.get('slot_owner');
  if (owner !== undefined)
    for (let i = 0; i < CORE1_SLOTS; i++) {
      const v = wordAt(r, owner + 4 * i);
      if (v !== null) slotOwner.push(hex(v));
    }
  const slots: Decoded['core1_slots'] = [];
  const slotRange = r.find((x) => x.name === 'core1-slots');
  if (slotRange)
    for (let i = 0; i < CORE1_SLOTS; i++) {
      const o = i * CORE1_SLOT_BYTES;
      slots.push({
        index: i,
        channel: u32(slotRange.bytes, o),
        core: u32(slotRange.bytes, o + 4),
        result: u32(slotRange.bytes, o + 8),
        kind: u32(slotRange.bytes, o + 12),
        selector: hex(u32(slotRange.bytes, o + 16)),
      });
    }
  const tickRange = r.find((x) => x.name === 'tick');
  const tick = tickRange ? u32(tickRange.bytes, 0) : null;
  const states: Decoded['core1_states'] = {};
  for (const s of STATES) if (plan.fields.has(s)) states[s] = core1State(r, plan.fields.get(s));
  const d: Decoded = {
    passes_running: field('x70_still_passes_running'),
    runs: field('x70_still_runs'),
    arms: field('x70_still_arms'),
    core1_refused: field('x70_core1_refused'),
    slot_owner: slotOwner,
    arena,
    arena_pointer: pointer === null ? null : hex(pointer),
    arena_in_graphics_heap: pointer === null ? null : pointer >= GRAPHICS_HEAP_BASE,
    core1_slots: slots,
    busy_slots: slots.filter((s) => s.kind !== 0).map((s) => s.index),
    tick,
    tick_delta: tick !== null && previousTick !== null ? (tick - previousTick) >>> 0 : null,
    core1_states: states,
  };
  if (plan.set === 'full') {
    const w = r.find((x) => x.name === 'word-00d68d74');
    d.word_00d68d74 = w ? hex(u32(w.bytes, 0)) : null;
    if (sample.heap) {
      d.graphics_free_bytes = sample.heap.freeBytes;
      d.graphics_largest_free = sample.heap.largestFree;
      d.graphics_nodes = sample.heap.nodes.length;
      d.graphics_walk_end = sample.heap.end;
    }
  }
  return d;
}

const num = (v: number | null) => (v === null ? '?' : String(v));

/** One compact line per sample for the terminal. */
export function summaryLine(sample: Sample, d: Decoded): string {
  if (d.matte) return `#${sample.n} t=${(sample.ms / 1000).toFixed(1)}s ${matteLine(d.matte)}`;
  if (d.focus) return `#${sample.n} t=${(sample.ms / 1000).toFixed(1)}s ${focusLine(d.focus)}`;
  if (d.pr3463) return `#${sample.n} t=${(sample.ms / 1000).toFixed(1)}s ${pr3463Line(d.pr3463)}`;
  if (d.pr3463b) return `#${sample.n} t=${(sample.ms / 1000).toFixed(1)}s ${pr3463bLine(d.pr3463b)}`;
  if (d.shutter) return `#${sample.n} t=${(sample.ms / 1000).toFixed(1)}s ${shutterLine(d.shutter)}`;
  if (d.raf3607) return `#${sample.n} t=${(sample.ms / 1000).toFixed(1)}s ${raf3607Line(d.raf3607)}`;
  if (d.controls) return `#${sample.n} t=${(sample.ms / 1000).toFixed(1)}s ${controlsLine(d.controls)}`;
  const a = d.arena;
  const ptr = d.arena_pointer === null ? '?' : `${d.arena_pointer}${d.arena_in_graphics_heap ? '(gfx)' : ''}`;
  const busy = d.core1_slots.filter((s) => s.kind !== 0).map((s) => `${s.index}:k${s.kind}/${s.selector}`);
  const parts = [
    `#${sample.n}`,
    `t=${(sample.ms / 1000).toFixed(1)}s`,
    `dtick=${num(d.tick_delta)}`,
    `running=${num(d.passes_running)}`,
    `runs=${num(d.runs)}`,
    `arena acq=${num(a.acquired)} ret=${num(a.returned)} fail=${num(a.failed)} ptr=${ptr}`,
    `busy=${busy.length ? busy.join(',') : '-'}`,
  ];
  if (d.graphics_largest_free !== undefined) parts.push(`gfx-maxfree=${hex(d.graphics_largest_free)}`);
  return parts.join(' ');
}

// ── sampling ───────────────────────────────────────────────────────────────

async function walkHeap(ctx: Context): Promise<HeapWalk> {
  const sentinel = WATCH_FIRMWARE.graphicsHeap;
  const head = await ctx.memory.read(sentinel, HEAP_NODE_BYTES);
  const raw = [Buffer.from(head).toString('hex')];
  const nodes: HeapNode[] = [];
  const seen = new Set<number>([sentinel]);
  let next = u32(head, 4);
  let end: HeapWalk['end'] = 'cap';
  while (nodes.length < HEAP_MAX_NODES) {
    if (next === 0) {
      end = 'null';
      break;
    }
    if (next === sentinel) {
      end = 'sentinel';
      break;
    }
    if (seen.has(next)) {
      end = 'loop';
      break;
    }
    // Only follow word-aligned DRAM links: never wander into MMIO on a corrupt list.
    if (next % 4 || next >= DRAM_END) {
      end = 'bad-link';
      break;
    }
    seen.add(next);
    const b = await ctx.memory.read(next, HEAP_NODE_BYTES);
    raw.push(Buffer.from(b).toString('hex'));
    nodes.push({ address: next, next: u32(b, 4), base: u32(b, 20), size: u32(b, 24), free: b[28] !== 0 });
    next = u32(b, 4);
  }
  const free = nodes.filter((x) => x.free);
  return {
    nodes,
    end,
    freeBytes: free.reduce((s, x) => s + x.size, 0),
    largestFree: free.reduce((m, x) => Math.max(m, x.size), 0),
    raw,
  };
}

export async function takeSample(ctx: Context, plan: WatchPlan, n: number, startedAt: number): Promise<Sample> {
  const at = new Date();
  const ranges: RangeBytes[] = [];
  for (const range of plan.ranges) ranges.push({ name: range.name, address: range.address, bytes: await ctx.memory.read(range.address, range.size) });
  if (plan.matte) {
    // Group 34's descriptor in the record set selected now (firmware table, 16 bytes).
    const state = plan.matte.fields.get('record_object_group_state');
    const r = ranges.find((x) => x.name === 'record-set');
    if (state !== undefined && r) {
      const selected = u32(r.bytes, 0);
      if (selected < MATTE_FIRMWARE.sets) {
        const address = groupDescriptor(MATTE_GROUP, selected);
        ranges.push({ name: 'group34-descriptor', address, bytes: await ctx.memory.read(address, 16) });
      }
    }
  }
  if (plan.focus) {
    // The file count lives in the storage context [storage_file_context_slot] points to.
    const r = ranges.find((x) => x.name === 'storage-slot');
    const context = r ? u32(r.bytes, 0) : 0;
    if (context && context % 4 === 0 && context < DRAM_END)
      ranges.push({ name: 'file-count', address: context + FOCUS_FIRMWARE.fileCount, bytes: await ctx.memory.read(context + FOCUS_FIRMWARE.fileCount, 4) });
  }
  if (plan.pr3463) {
    // Each semaphore's control block through the live owner and kernel roots, then its config
    // (pointers checked to stay in DRAM: dramPointer in watch-pr3463.ts).
    for (const f of pr3463Followups(ranges)) ranges.push({ name: f.name, address: f.address, bytes: await ctx.memory.read(f.address, f.size) });
    for (const f of pr3463ConfigFollowups(ranges)) ranges.push({ name: f.name, address: f.address, bytes: await ctx.memory.read(f.address, f.size) });
  }
  if (plan.pr3463b) {
    // Each worker's TCB through the live task tables, then its config (pointers kept in DRAM).
    for (const f of pr3463bTaskFollowups(ranges)) ranges.push({ name: f.name, address: f.address, bytes: await ctx.memory.read(f.address, f.size) });
    for (const f of pr3463bConfigFollowups(ranges)) ranges.push({ name: f.name, address: f.address, bytes: await ctx.memory.read(f.address, f.size) });
  }
  if (plan.raf3607)
    for (const f of raf3607Followups(ranges)) ranges.push({ name: f.name, address: f.address, bytes: await ctx.memory.read(f.address, f.size) });
  const sample: Sample = { n, at: at.toISOString(), ms: at.getTime() - startedAt, ranges };
  if (plan.heap) sample.heap = await walkHeap(ctx);
  return sample;
}

export function sampleRecord(sample: Sample, d: Decoded): Record<string, unknown> {
  const ranges: Record<string, { address: string; hex: string }> = {};
  for (const r of sample.ranges) ranges[r.name] = { address: hex(r.address), hex: Buffer.from(r.bytes).toString('hex') };
  const record: Record<string, unknown> = { n: sample.n, at: sample.at, ms: sample.ms, ranges, decoded: d };
  if (sample.heap)
    record.graphicsHeap = {
      sentinel: hex(WATCH_FIRMWARE.graphicsHeap),
      end: sample.heap.end,
      nodes: sample.heap.nodes.map((x) => ({ address: hex(x.address), base: hex(x.base), size: x.size, free: x.free })),
      raw: sample.heap.raw,
    };
  return record;
}

export interface WatchOptions {
  set: WatchSet;
  intervalMs: number;
  /** 0: until stopped. */
  durationMs: number;
  /** Aborted by Ctrl-C: the stage ends after the read in flight. */
  signal?: AbortSignal;
  /** JSONL path; default <logDir>/watch-<date>.jsonl. */
  out?: string;
  /** Called with each summary line. */
  onLine?: (line: string) => void;
  /** Stop after this many samples (tests). */
  maxSamples?: number;
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function watch(ctx: Context, opts: WatchOptions): Promise<Record<string, unknown>> {
  const plan = watchPlan(ctx.image, opts.set);
  const stamp = ctx.log.startedAt.toISOString().replaceAll(':', '-').replace(/\..*/, '');
  const out = opts.out ?? join(ctx.logDir, `watch-${stamp}.jsonl`);
  mkdirSync(join(out, '..'), { recursive: true });
  ctx.log.trace('watch-plan', {
    set: plan.set,
    ranges: plan.ranges.map((r) => ({ name: r.name, address: hex(r.address), size: r.size, source: r.source })),
    missing: plan.missing,
  });
  if (plan.missing.length) ctx.progress?.(`watch: symbols missing from mods.elf, ranges skipped: ${plan.missing.join(', ')}`);
  const restore = await ensureDebug(ctx.memory.session, ctx.log.trace);
  const startedAt = Date.now();
  let samples = 0;
  let previousTick: number | null = null;
  let stoppedBy = 'duration';
  let last: Decoded | null = null;
  try {
    for (;;) {
      if (opts.signal?.aborted) {
        stoppedBy = 'interrupt';
        break;
      }
      if (opts.maxSamples !== undefined && samples >= opts.maxSamples) {
        stoppedBy = 'samples';
        break;
      }
      const t0 = Date.now();
      if (opts.durationMs > 0 && t0 - startedAt >= opts.durationMs) break;
      const sample = await takeSample(ctx, plan, samples, startedAt);
      const d = decodeSample(plan, sample, previousTick);
      previousTick = d.tick;
      last = d;
      appendFileSync(out, JSON.stringify(sampleRecord(sample, d)) + '\n');
      opts.onLine?.(summaryLine(sample, d));
      samples++;
      await pause(opts.intervalMs - (Date.now() - t0), opts.signal);
    }
  } finally {
    await restore();
  }
  return {
    jsonl: out,
    set: plan.set,
    samples,
    stoppedBy,
    seconds: (Date.now() - startedAt) / 1000,
    ranges: plan.ranges.map((r) => ({ name: r.name, address: hex(r.address), size: r.size, source: r.source })),
    missing: plan.missing,
    last,
  };
}
