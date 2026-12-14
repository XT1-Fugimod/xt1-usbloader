// The 'matte' watch set: why MATTE adds no border on the X-T1. Read-only.
// Every image address comes from mods.elf (symbols, or the movw/movt pair of a
// mod function for a static). Firmware facts are the record-group tables
// below, each proven by disassembly of xt1-552.
import type { ModImage } from './image.ts';
import { hex, u32 } from './util.ts';

/** xt1-552 record-group layout (lib/record-memory target fields, README). */
export const MATTE_FIRMWARE = {
  /** Main groups 0..20, 16 bytes each: record_object_group 0x0115dc0c movw/movt. */
  groupsMain: 0x013d7320,
  /** Extended groups 21..95 of each set, 75 per set: record_object_group 0x0115dc1c movw/movt. */
  groupsExtended: 0x013dec2c,
  groupsPerSet: 75,
  /** record_object_group_state.selected < 12 (0x0115dd70 cmp r3, #11). */
  sets: 12,
  /** Canonical slot bitmap row: 60 bytes (0x0115de18; target record_group_reservation_bytes). */
  reservationRow: 60,
} as const;

/** The JPEG slice group matte's canvas is built from (lib/record-memory planes.c). */
export const MATTE_GROUP = 34;
const GROUP_BYTES = 16;

/** Layout of the mod's static `plane` (capture_common.h, x70_record_plane_pool.h). */
const POOL_LEASES = 93;
const LEASE_BYTES = 24;
const PLANES_OFFSET = POOL_LEASES * LEASE_BYTES; // 2232
const POOL_MAX_PLANES = 11;
const LEASE_COUNT_OFFSET = PLANES_OFFSET + POOL_MAX_PLANES * 16; // 2408
const GEOMETRY_OFFSET = LEASE_COUNT_OFFSET + 8; // 2416
const ACTIVE_OFFSET = GEOMETRY_OFFSET + 48; // 2464

/** ui_input_settings on xt1-552 (generated header): eContMode, eQuality..eCcdRaw. */
const UI_CONT_MODE = 0x0c;
const UI_QUALITY = 0xd8;
const UI_ASPECT = 0xe0;
const UI_CCD_RAW = 0xe4;

/** Stock live overlap records (512 x 44 bytes): the first ones, enough for a capture. */
const OVERLAP_RECORDS = 48;
const OVERLAP_RECORD_BYTES = 44;

const COUNTERS = ['Matte_shots', 'Matte_lastStatus', 'Matte_lastWidth', 'Matte_lastHeight', 'Matte_composeCalls', 'Matte_skipStatus'] as const;
/** Present only in images built with the matte diagnostics (img-mattefix and later). */
const DIAGNOSTICS: [string, number][] = [
  ['Matte_lastSelected', 4],
  ['Matte_lastEvents', 4],
  ['Matte_lastReserve', 4],
  ['Matte_lastInput', 44],
  ['Matte_lastPacket', 80],
];
const SETTINGS: [string, number][] = [
  ['Matte_enabled', 4],
  ['Matte_colorSetting', 4],
  ['Matte_borderSetting', 4],
  ['Matte_shrinkSetting', 4],
  ['Matte_ratioWidth', 2],
  ['Matte_ratioHeight', 2],
];

export interface MatteRange {
  name: string;
  address: number;
  size: number;
  source: string;
}

export interface MattePlan {
  ranges: MatteRange[];
  fields: Map<string, number>;
  missing: string[];
}

type Image = Pick<ModImage, 'symbols'> & Partial<Pick<ModImage, 'regions'>>;

function imageWord(image: Image, address: number): number | null {
  for (const r of image.regions ?? [])
    if (address >= r.address && address + 4 <= r.address + r.bytes.length) return u32(r.bytes, address - r.address);
  return null;
}

/**
 * The address a function loads with movw/movt into one register: how a mod
 * function reaches a static that has no unique symbol (lib/matte's `registered`).
 */
export function movwMovtTarget(image: Image, fn: string, words = 12): number | null {
  const start = image.symbols.get(fn);
  if (start === undefined) return null;
  const low = new Map<number, number>();
  for (let i = 0; i < words; i++) {
    const w = imageWord(image, start + i * 4);
    if (w === null) return null;
    const rd = (w >>> 12) & 15;
    const imm = ((w >>> 4) & 0xf000) | (w & 0xfff);
    if ((w & 0x0ff00000) === 0x03000000) low.set(rd, imm); // movw
    else if ((w & 0x0ff00000) === 0x03400000 && low.has(rd)) return ((imm << 16) | (low.get(rd) as number)) >>> 0; // movt
  }
  return null;
}

/** One range covering the listed symbols (each must sit within 4 packets of the lowest). */
function cover(image: Image, name: string, list: [string, number][], plan: MattePlan, required: boolean) {
  const found = list.map(([s, n]) => [s, image.symbols.get(s), n] as const).filter((x) => x[1] !== undefined) as [string, number, number][];
  if (required) for (const [s] of list) if (!image.symbols.has(s)) plan.missing.push(s);
  if (!found.length) return;
  const low = Math.min(...found.map((x) => x[1]));
  const high = Math.max(...found.map((x) => x[1] + x[2]));
  if (high - low <= 4 * 248) {
    plan.ranges.push({ name, address: low, size: high - low, source: 'elf' });
    for (const [s, a] of found) plan.fields.set(s, a);
    return;
  }
  for (const [s, a, n] of found) {
    plan.ranges.push({ name: s, address: a, size: n, source: 'elf' });
    plan.fields.set(s, a);
  }
}

export function mattePlan(image: Image): MattePlan {
  const plan: MattePlan = { ranges: [], fields: new Map(), missing: [] };
  cover(image, 'matte-counters', COUNTERS.map((s) => [s, 4]), plan, true);
  cover(image, 'matte-diagnostics', DIAGNOSTICS, plan, false);
  cover(image, 'matte-settings', SETTINGS, plan, true);
  cover(image, 'still-runs', [['x70_still_arms', 4], ['x70_still_runs', 4]], plan, false);
  const sym = (s: string) => {
    const a = image.symbols.get(s);
    if (a === undefined) plan.missing.push(s);
    return a;
  };
  const state = sym('record_object_group_state');
  if (state !== undefined) {
    plan.ranges.push({ name: 'record-set', address: state, size: 4, source: 'elf' });
    plan.fields.set('record_object_group_state', state);
  }
  const bitmap = sym('record_group_reservations');
  if (bitmap !== undefined) {
    const at = bitmap + MATTE_GROUP * MATTE_FIRMWARE.reservationRow;
    plan.ranges.push({ name: 'group34-reserved', address: at, size: MATTE_FIRMWARE.reservationRow, source: 'elf+offset' });
    plan.fields.set('group34-reserved', at);
  }
  const ui = sym('ui_input_settings');
  if (ui !== undefined) {
    plan.ranges.push({ name: 'ui-cont-mode', address: ui + UI_CONT_MODE, size: 4, source: 'elf+offset' });
    plan.ranges.push({ name: 'ui-quality-raw', address: ui + UI_QUALITY, size: UI_CCD_RAW + 4 - UI_QUALITY, source: 'elf+offset' });
    plan.fields.set('ui_input_settings', ui);
  }
  const plane = sym('plane');
  if (plane !== undefined) {
    plan.ranges.push({ name: 'matte-plane-lease0', address: plane, size: LEASE_BYTES, source: 'elf' });
    plan.ranges.push({ name: 'matte-plane-state', address: plane + PLANES_OFFSET, size: ACTIVE_OFFSET + 4 - PLANES_OFFSET, source: 'elf+offset' });
    plan.fields.set('plane', plane);
  }
  const records = sym('record_group_object_records');
  if (records !== undefined) {
    plan.ranges.push({ name: 'overlap-records', address: records, size: OVERLAP_RECORDS * OVERLAP_RECORD_BYTES, source: 'elf' });
    plan.fields.set('record_group_object_records', records);
  }
  const slot = sym('compose_slot');
  if (slot !== undefined) {
    plan.ranges.push({ name: 'compose-slot', address: slot, size: 44 + 80 + 12, source: 'elf' });
    plan.fields.set('compose_slot', slot);
  }
  const registered = movwMovtTarget(image, 'FM_MatteCapture_current');
  if (registered === null) plan.missing.push('FM_MatteCapture_current (registered)');
  else {
    plan.ranges.push({ name: 'matte-registered', address: registered, size: 4, source: 'elf-code' });
    plan.fields.set('registered', registered);
  }
  return plan;
}

/** Address of group `index`'s descriptor in resource set `selected`. */
export function groupDescriptor(index: number, selected: number): number {
  if (index <= 20) return MATTE_FIRMWARE.groupsMain + index * GROUP_BYTES;
  return MATTE_FIRMWARE.groupsExtended + (selected * MATTE_FIRMWARE.groupsPerSet - 21 + index) * GROUP_BYTES;
}

export interface MatteBytes {
  name: string;
  address: number;
  bytes: Uint8Array;
}

function wordIn(ranges: MatteBytes[], address: number | undefined, offset = 0): number | null {
  if (address === undefined) return null;
  const a = address + offset;
  for (const r of ranges) if (a >= r.address && a + 4 <= r.address + r.bytes.length) return u32(r.bytes, a - r.address);
  return null;
}
function halfIn(ranges: MatteBytes[], address: number | undefined): number | null {
  if (address === undefined) return null;
  for (const r of ranges)
    if (address >= r.address && address + 2 <= r.address + r.bytes.length) {
      const o = address - r.address;
      return r.bytes[o] | (r.bytes[o + 1] << 8);
    }
  return null;
}
function wordsIn(ranges: MatteBytes[], address: number | undefined, count: number): number[] | null {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const w = wordIn(ranges, address, i * 4);
    if (w === null) return null;
    out.push(w);
  }
  return out;
}

const signed12 = (v: number) => (v & 0x800 ? (v & 0xfff) - 0x1000 : v & 0xfff);
const signed16 = (v: number) => (v & 0x8000 ? (v & 0xffff) - 0x10000 : v & 0xffff);

/** Matte_skipStatus in words (matte/capture_common.h compose). */
export function skipMeaning(status: number | null): string {
  if (status === null) return '?';
  if (status === 0) return 'none (last compose succeeded, or no compose yet)';
  if (status === 1) return 'bad primary input (null data or smaller than 16x8)';
  const kind = status >>> 16;
  if (kind === 2) {
    const modes = (status >>> 8) & 0xff;
    if (!modes) return 'policy disabled (MATTE off, feature hidden, or a focus-bracket series)';
    const names = [['RAW', 1], ['RAW+JPEG', 2], ['CONTINUOUS', 4], ['HEIF', 8], ['UNKNOWN-ccd_raw', 16]]
      .filter(([, b]) => modes & (b as number))
      .map(([n]) => n);
    return `still mode excluded: ${names.join('+')}`;
  }
  if (kind === 3) {
    const sub = status & 0xffff;
    return sub === 1
      ? 'render: stock Resize packet refused (alignment/stride/shift checks)'
      : sub === 2
        ? 'render: canvas inset misaligned'
        : sub === 3
          ? 'render: image_warp reported an error (events bit 0x20)'
          : 'render failed (older image: no sub-status)';
  }
  if (kind === 4) return `geometry refused (${signed16(status)})`;
  if (kind === 5) {
    const s = signed12(status);
    const why: Record<string, string> = {
      '1': 'no free contiguous group-34 slices (or semaphore busy)',
      '2': 'group 34 unusable in the selected record set (empty, shared bucket or not canonical)',
      '-2': 'record set changed during the reservation',
      '-3': 'overlap registry full',
      '-16': 'plane pool not empty (a previous canvas was never released)',
      '-22': 'bad request (canvas over 128 MiB or pool full)',
    };
    return `group-34 reservation failed (${s}): ${why[String(s)] ?? 'see lib/record-memory'}`;
  }
  return 'unknown';
}

export interface MatteDecoded {
  compose_calls: number | null;
  shots: number | null;
  skip_status: string | null;
  skip_meaning: string;
  last_status: number | null;
  last_size: string | null;
  still_runs: number | null;
  registered: string | null;
  settings: { enabled: number | null; color: number | null; border: number | null; shrink: number | null; ratio: string | null };
  ui: { cont_mode: number | null; quality: number | null; aspect: number | null; ccd_raw: number | null };
  record_set: number | null;
  group34: { descriptor: string; handle: string; count: number; bucket: number; entries: string } | null;
  group34_reserved_slots: number | null;
  plane: { active: number | null; leases: number | null; planes: number | null; plane0: string | null; lease0: string | null; geometry: number[] | null };
  compose_slot_used: number | null;
  /** Live stock records (frame != 0) among the first OVERLAP_RECORDS: group, code, canonical span. */
  records: { frame: number; group: number; code: number; kind: number; start: string; bytes: number }[] | null;
  diagnostics: {
    selected_at_compose: number | null;
    warp_events: string | null;
    reserve_status: number | null;
    input: number[] | null;
    packet: number[] | null;
  } | null;
}

function liveRecords(range: MatteBytes | undefined): MatteDecoded['records'] {
  if (!range) return null;
  const out: NonNullable<MatteDecoded['records']> = [];
  for (let o = 0; o + OVERLAP_RECORD_BYTES <= range.bytes.length; o += OVERLAP_RECORD_BYTES) {
    const frame = (u32(range.bytes, o) << 16) >> 16;
    if (frame === 0) break;
    const rows = u32(range.bytes, o + 28) * u32(range.bytes, o + 36);
    out.push({
      frame,
      group: u32(range.bytes, o + 4),
      code: (u32(range.bytes, o + 12) << 16) >> 16,
      kind: u32(range.bytes, o + 16),
      start: hex(u32(range.bytes, o + 20)),
      bytes: Math.max(u32(range.bytes, o + 24), rows),
    });
  }
  return out;
}

export function decodeMatte(plan: MattePlan, ranges: MatteBytes[]): MatteDecoded {
  const f = (s: string) => wordIn(ranges, plan.fields.get(s));
  const sel = f('record_object_group_state');
  const groupRange = ranges.find((r) => r.name === 'group34-descriptor');
  const bits = ranges.find((r) => r.name === 'group34-reserved');
  let reserved: number | null = null;
  if (bits) {
    reserved = 0;
    for (const b of bits.bytes) for (let i = 0; i < 8; i++) if (b & (1 << i)) reserved++;
  }
  const plane = plan.fields.get('plane');
  const state = plane === undefined ? undefined : plane;
  const slot = plan.fields.get('compose_slot');
  const lease0 = wordsIn(ranges, plane, 6);
  const plane0 = wordsIn(ranges, state === undefined ? undefined : state + PLANES_OFFSET, 4);
  const ui = plan.fields.get('ui_input_settings');
  const skip = f('Matte_skipStatus');
  const diag = plan.fields.has('Matte_lastSelected');
  const events = f('Matte_lastEvents');
  return {
    compose_calls: f('Matte_composeCalls'),
    shots: f('Matte_shots'),
    skip_status: skip === null ? null : hex(skip),
    skip_meaning: skipMeaning(skip),
    last_status: f('Matte_lastStatus'),
    last_size: f('Matte_lastWidth') === null ? null : `${f('Matte_lastWidth')}x${f('Matte_lastHeight')}`,
    still_runs: f('x70_still_runs'),
    registered: f('registered') === null ? null : hex(f('registered') as number),
    settings: {
      enabled: f('Matte_enabled'),
      color: f('Matte_colorSetting'),
      border: f('Matte_borderSetting'),
      shrink: f('Matte_shrinkSetting'),
      ratio: halfIn(ranges, plan.fields.get('Matte_ratioWidth')) === null
        ? null
        : `${halfIn(ranges, plan.fields.get('Matte_ratioWidth'))}:${halfIn(ranges, plan.fields.get('Matte_ratioHeight'))}`,
    },
    ui: {
      cont_mode: wordIn(ranges, ui, UI_CONT_MODE),
      quality: wordIn(ranges, ui, UI_QUALITY),
      aspect: wordIn(ranges, ui, UI_ASPECT),
      ccd_raw: wordIn(ranges, ui, UI_CCD_RAW),
    },
    record_set: sel,
    group34: groupRange
      ? {
          descriptor: hex(groupRange.address),
          handle: hex(u32(groupRange.bytes, 0)),
          count: (u32(groupRange.bytes, 4) << 16) >> 16,
          bucket: u32(groupRange.bytes, 8),
          entries: hex(u32(groupRange.bytes, 12)),
        }
      : null,
    group34_reserved_slots: reserved,
    plane: {
      active: wordIn(ranges, state, ACTIVE_OFFSET),
      leases: wordIn(ranges, state, LEASE_COUNT_OFFSET),
      planes: wordIn(ranges, state, LEASE_COUNT_OFFSET + 4),
      plane0: plane0 ? `${hex(plane0[0])}+${hex(plane0[1])}` : null,
      lease0: lease0 ? `code=${lease0[0] & 0xffff} group=${lease0[1]} set=${lease0[3]} ${hex(lease0[4])}+${hex(lease0[5])}` : null,
      geometry: wordsIn(ranges, state === undefined ? undefined : state + GEOMETRY_OFFSET, 12),
    },
    compose_slot_used: wordIn(ranges, slot, 44 + 80 + 8),
    records: liveRecords(ranges.find((r) => r.name === 'overlap-records')),
    diagnostics: diag
      ? {
          selected_at_compose: f('Matte_lastSelected'),
          warp_events: events === null ? null : hex(events),
          reserve_status: f('Matte_lastReserve') === null ? null : (f('Matte_lastReserve') as number) | 0,
          input: wordsIn(ranges, plan.fields.get('Matte_lastInput'), 11),
          packet: wordsIn(ranges, plan.fields.get('Matte_lastPacket'), 20),
        }
      : null,
  };
}

const n = (v: number | null) => (v === null ? '?' : String(v));

export function matteLine(d: MatteDecoded): string {
  const g = d.group34 ? `${d.group34.count}/${n(d.group34_reserved_slots)}held` : 'none';
  const parts = [
    `calls=${n(d.compose_calls)}`,
    `shots=${n(d.shots)}`,
    `skip=${d.skip_status ?? '?'}`,
    `runs=${n(d.still_runs)}`,
    `set=${n(d.record_set)}`,
    `g34=${g}`,
    `reg=${d.registered ?? '?'}`,
    `on=${n(d.settings.enabled)} border=${n(d.settings.border)} ratio=${d.settings.ratio ?? '?'} shrink=${n(d.settings.shrink)}`,
    `ccd_raw=${n(d.ui.ccd_raw)} cont=${n(d.ui.cont_mode)}`,
    `records=${d.records ? d.records.length : '?'}`,
  ];
  if (d.diagnostics) {
    const i = d.diagnostics.input;
    parts.push(`at-compose set=${n(d.diagnostics.selected_at_compose)} in=${i ? `${i[0]}x${i[2]}` : '?'} reserve=${n(d.diagnostics.reserve_status)}`);
  }
  return parts.join(' ') + ` | ${d.skip_meaning}`;
}
