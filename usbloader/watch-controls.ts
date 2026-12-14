// The 'controls' watch set: does a button bound in SET-UP > BUTTON/DIAL SETTING
// reach its action on the X-T1? Read-only. It reads the bindings state of
// lib/bindings (core/bindings.c, core/buttons.c, core/indicator.c): the action
// each control is bound to, the last key the bindings filter saw, the outcome
// of the last bound button press and the applied-actions counter. Every
// address comes from mods.elf symbols; the names of the bound actions are read
// from the image's own fujimod_binding_names table, offline.
import type { ModImage } from './image.ts';
import { hex, u32 } from './util.ts';

/** xt1-552 bindable controls, in fujimod_controls order (bindings_catalog.c
 * generated from decomp/firmwares/xt1-552/control-mod.generated.json). */
export const CONTROLS = ['ae_lock_button', 'af_lock_button', 'fn1_button', 'quick_menu_button'] as const;
/** UI key codes of those controls (control-ids.generated.json scanner rows 15, 14, 19, 10). */
export const KEY_NAMES: Record<number, string> = { 37: 'AE-L', 527: 'AF-L', 548: 'Fn1', 50: 'Q' };
/** fujimod_binding_last_press low half: how the press ended (core/bindings.c button_press). */
export const PRESS_STEPPED = 0xfffe;
export const PRESS_TRIGGER = 0xfffd;
export const PRESS_NO_ACTION = 0xfffc;

const N = CONTROLS.length;
/** [symbol, size in bytes]. */
const STATE: [string, number][] = [
  ['fujimod_bindings', 4 * N],
  ['fujimod_binding_notch', 4 * N],
  ['fujimod_input_owned', N],
  ['fujimod_binding_button_held', 4 * N],
  ['fujimod_binding_actions_applied', 4],
  ['fujimod_binding_last_key', 4],
  ['fujimod_binding_last_press', 4],
  ['bindings_indicator_shown', 4],
  ['bindings_indicator_key', 4],
  ['bindings_trigger_status', 4],
];

export interface ControlsRange {
  name: string;
  address: number;
  size: number;
  source: string;
}

export interface ControlsPlan {
  ranges: ControlsRange[];
  fields: Map<string, number>;
  /** Binding id -> saved name, from the image's fujimod_binding_names. */
  names: string[];
  missing: string[];
}

type Image = Pick<ModImage, 'symbols'> & Partial<Pick<ModImage, 'regions'>>;

function imageBytes(image: Image, address: number, size: number): Uint8Array | null {
  for (const r of image.regions ?? [])
    if (address >= r.address && address + size <= r.address + r.bytes.length) return r.bytes.subarray(address - r.address, address - r.address + size);
  return null;
}

function imageString(image: Image, address: number): string | null {
  for (const r of image.regions ?? []) {
    if (address < r.address || address >= r.address + r.bytes.length) continue;
    const from = address - r.address;
    const end = r.bytes.indexOf(0, from);
    if (end < 0 || end - from > 64) return null;
    return new TextDecoder().decode(r.bytes.subarray(from, end));
  }
  return null;
}

/** The binding names table, read from the image (no camera read). */
export function bindingNames(image: Image): string[] {
  const table = image.symbols.get('fujimod_binding_names');
  const names: string[] = [];
  if (table === undefined) return names;
  for (let i = 0; i < 128; i++) {
    const w = imageBytes(image, table + 4 * i, 4);
    if (!w) break;
    const p = u32(w, 0);
    if (p === 0) {
      names.push('');
      continue;
    }
    const s = imageString(image, p);
    if (s === null) break;
    names.push(s);
  }
  while (names.length && names[names.length - 1] === '') names.pop();
  return names;
}

export function controlsPlan(image: Image): ControlsPlan {
  const plan: ControlsPlan = { ranges: [], fields: new Map(), names: bindingNames(image), missing: [] };
  const found: [string, number, number][] = [];
  for (const [s, size] of STATE) {
    const a = image.symbols.get(s);
    if (a === undefined) plan.missing.push(s);
    else found.push([s, a, size]);
  }
  if (!plan.names.length) plan.missing.push('fujimod_binding_names (names)');
  // Neighbouring symbols share one read while the span fits in a packet.
  found.sort((x, y) => x[1] - y[1]);
  let group: [string, number, number][] = [];
  const flush = () => {
    if (!group.length) return;
    const low = group[0][1];
    const high = Math.max(...group.map((x) => x[1] + x[2]));
    plan.ranges.push({ name: plan.ranges.length ? `bindings-${plan.ranges.length}` : 'bindings', address: low, size: high - low, source: 'elf' });
    for (const [s, a] of group) plan.fields.set(s, a);
    group = [];
  };
  for (const item of found) {
    if (group.length && item[1] + item[2] - group[0][1] > 248) flush();
    group.push(item);
  }
  flush();
  return plan;
}

export interface ControlsBytes {
  name: string;
  address: number;
  bytes: Uint8Array;
}

function bytesAt(ranges: ControlsBytes[], address: number | undefined, size: number): Uint8Array | null {
  if (address === undefined) return null;
  for (const r of ranges)
    if (address >= r.address && address + size <= r.address + r.bytes.length) return r.bytes.subarray(address - r.address, address - r.address + size);
  return null;
}

export interface ControlDecoded {
  control: string;
  binding: number | null;
  action: string | null;
  held: number | null;
  owned: number | null;
}

export interface ControlsDecoded {
  controls: ControlDecoded[];
  applied: number | null;
  last_key: { code: number; key: string; phase: string } | null;
  last_press: { control: string; binding: number; action: string | null; outcome: string } | null;
  indicator: { shown: number | null; key: number | null };
  trigger_status: number | null;
}

const PHASES: Record<number, string> = { 0: 'press', 0x80: 'release' };

function outcome(low: number): string {
  if (low === PRESS_STEPPED) return 'stepped (next choice applied)';
  if (low === PRESS_TRIGGER) return 'trigger started';
  if (low === PRESS_NO_ACTION) return 'bound action not registered (stock kept the key)';
  return `picker opened (${low})`;
}

export function decodeControls(plan: ControlsPlan, ranges: ControlsBytes[]): ControlsDecoded {
  const word = (s: string, i = 0): number | null => {
    const b = bytesAt(ranges, plan.fields.has(s) ? (plan.fields.get(s) as number) + 4 * i : undefined, 4);
    return b ? u32(b, 0) : null;
  };
  const name = (binding: number | null) => (binding === null ? null : binding === 0 ? 'DEFAULT' : (plan.names[binding] ?? `#${binding}`));
  const owned = bytesAt(ranges, plan.fields.get('fujimod_input_owned'), N);
  const controls = CONTROLS.map((control, i) => {
    const binding = word('fujimod_bindings', i);
    return { control, binding, action: name(binding), held: word('fujimod_binding_button_held', i), owned: owned ? owned[i] : null };
  });
  const key = word('fujimod_binding_last_key');
  const press = word('fujimod_binding_last_press');
  return {
    controls,
    applied: word('fujimod_binding_actions_applied'),
    last_key: key === null || key === 0 ? null : { code: key & 0xffff, key: KEY_NAMES[key & 0xffff] ?? hex(key & 0xffff), phase: PHASES[key >>> 16] ?? hex(key >>> 16) },
    last_press:
      press === null || press === 0
        ? null
        : { control: CONTROLS[press >>> 24] ?? `#${press >>> 24}`, binding: (press >>> 16) & 0xff, action: name((press >>> 16) & 0xff), outcome: outcome(press & 0xffff) },
    indicator: { shown: word('bindings_indicator_shown'), key: word('bindings_indicator_key') },
    trigger_status: word('bindings_trigger_status'),
  };
}

const n = (v: number | null) => (v === null ? '?' : String(v));

export function controlsLine(d: ControlsDecoded): string {
  const bound = d.controls.map((c) => `${c.control.replace('_button', '')}=${c.action ?? '?'}`).join(' ');
  const key = d.last_key ? `${d.last_key.key}/${d.last_key.phase}` : '-';
  const press = d.last_press ? `${d.last_press.control}:${d.last_press.action} ${d.last_press.outcome}` : '-';
  return `${bound} | key=${key} press=${press} applied=${n(d.applied)} indicator=${n(d.indicator.shown)}`;
}
