// The 'focus' watch set: why a FOCUS BKT press on the X-T1 takes one frame and
// no series. Read-only. Every image address comes from mods.elf (symbols, the
// literal-pool load of a mod function for a static, or the manifest's hook
// table); the firmware offsets below are proven by disassembly of xt1-552.
import type { ModImage } from './image.ts';
import { hex, u32 } from './util.ts';

/** xt1-552 firmware offsets, each from a disassembly of the stock code. */
export const FOCUS_FIRMWARE = {
  /** ui_input_settings + 0x0c: eContMode (generated layout); 0 = single frame. */
  contMode: 0x0c,
  /** ui_input_settings + 0xcc: eFocusMode, setter 0x008263ac; 0 = MODE_FOCUS_MF (name table 0x007cf2b4). */
  focusMode: 0xcc,
  /** [storage_file_context_slot] + 0x1fc: file count, incremented by
   * storage_file_update_numbering_after_step (0x008d1960..0x008d1968). */
  fileCount: 0x1fc,
} as const;

/** Global settings and series state, in two blocks (focus-bkt/focus_bkt.c). */
const SETTINGS = ['enabled', 'frames', 'step', 'interval', 'mode', 'start', 'startSet', 'end', 'endSet', 'guide'] as const;
const SERIES = [
  'taken', 'fired', 'planned', 'last_position', 'last_move', 'infinity', 'runFrames', 'runUnits', 'fnumber', 'dof',
  'fallback', 'first', 'phase', 'polls', 'stop', 'seen', 'held', 'after',
] as const;
/** Subscriber call counters (lib/event dispatch.c increments each before the handler). */
const COUNTERS: [string, string][] = [
  ['saved', 'fm_on_counters_FM_PictureSaved_saved'],
  ['exposed', 'fm_on_counters_FM_PictureExposed_exposed'],
  ['series_asked', 'fm_on_counters_FM_PictureSeriesAsked_series_asked'],
];
/** prompt.c statics, through the first `ldr rX, [pc, #imm]` of a function that uses them. */
const STATICS: [string, string][] = [
  ['left', 'FocusBkt_showLeft'],
  ['prompt_step', 'FocusBkt_showPrompt'],
  ['ready_frames', 'FocusBkt_readyFrames'],
];

export interface FocusRange {
  name: string;
  address: number;
  size: number;
  source: string;
}

export interface FocusPlan {
  ranges: FocusRange[];
  fields: Map<string, number>;
  /** The X-T1 save hook sites (storage_file_complete_step and _async) and the word each should hold. */
  hooks: { name: string; address: number; old: number; new: number }[];
  /** [storage_file_context_slot], read first; the file count is read through it. */
  slot?: number;
  missing: string[];
}

type Image = Pick<ModImage, 'symbols'> & Partial<Pick<ModImage, 'regions' | 'hooks'>>;

function imageWord(image: Image, address: number): number | null {
  for (const r of image.regions ?? [])
    if (address >= r.address && address + 4 <= r.address + r.bytes.length) return u32(r.bytes, address - r.address);
  return null;
}

/** The address a function's first pc-relative literal load holds (a static with no unique symbol). */
export function ldrLiteralTarget(image: Image, fn: string, words = 4): number | null {
  const start = image.symbols.get(fn);
  if (start === undefined) return null;
  for (let i = 0; i < words; i++) {
    const at = start + i * 4;
    const w = imageWord(image, at);
    if (w === null) return null;
    if ((w & 0x0f7f0000) === 0x051f0000) {
      // ldr rX, [pc, #+/-imm12]: pc reads as the instruction + 8.
      const imm = w & 0xfff;
      const literal = at + 8 + (w & 0x00800000 ? imm : -imm);
      return imageWord(image, literal);
    }
  }
  return null;
}

function block(image: Image, name: string, symbols: string[], plan: FocusPlan) {
  const found: [string, number][] = [];
  for (const s of symbols) {
    const a = image.symbols.get(s);
    if (a === undefined) plan.missing.push(s);
    else found.push([s, a]);
  }
  if (!found.length) return;
  const low = Math.min(...found.map((x) => x[1]));
  const high = Math.max(...found.map((x) => x[1] + 4));
  if (high - low <= 248) {
    plan.ranges.push({ name, address: low, size: high - low, source: 'elf' });
    for (const [s, a] of found) plan.fields.set(s, a);
    return;
  }
  for (const [s, a] of found) {
    plan.ranges.push({ name: s, address: a, size: 4, source: 'elf' });
    plan.fields.set(s, a);
  }
}

export function focusPlan(image: Image): FocusPlan {
  const plan: FocusPlan = { ranges: [], fields: new Map(), hooks: [], missing: [] };
  block(image, 'focus-settings', SETTINGS.map((s) => `FM_focusBkt_${s}`), plan);
  block(image, 'focus-series', SERIES.map((s) => `FM_focusBkt_${s}`), plan);
  for (const [name, sym] of COUNTERS) {
    const a = image.symbols.get(sym);
    if (a === undefined) {
      if (name === 'saved') plan.missing.push(sym);
      continue;
    }
    plan.ranges.push({ name: `count-${name}`, address: a, size: 4, source: 'elf' });
    plan.fields.set(`count-${name}`, a);
  }
  for (const [name, fn] of STATICS) {
    const a = ldrLiteralTarget(image, fn);
    if (a === null) {
      plan.missing.push(`${fn} (${name})`);
      continue;
    }
    plan.ranges.push({ name, address: a, size: 4, source: 'elf-code' });
    plan.fields.set(name, a);
  }
  for (const s of ['FocusBkt_prompt', 'FocusBkt_plan_text']) {
    const a = image.symbols.get(s);
    if (a === undefined) plan.missing.push(s);
    else {
      plan.ranges.push({ name: s, address: a, size: 32, source: 'elf' });
      plan.fields.set(s, a);
    }
  }
  const ui = image.symbols.get('ui_input_settings');
  if (ui === undefined) plan.missing.push('ui_input_settings');
  else {
    plan.ranges.push({ name: 'ui-cont-mode', address: ui + FOCUS_FIRMWARE.contMode, size: 4, source: 'elf+offset' });
    plan.ranges.push({ name: 'ui-focus-mode', address: ui + FOCUS_FIRMWARE.focusMode, size: 4, source: 'elf+offset' });
    plan.fields.set('ui_input_settings', ui);
  }
  const slot = image.symbols.get('storage_file_context_slot');
  if (slot === undefined) plan.missing.push('storage_file_context_slot');
  else {
    plan.slot = slot;
    plan.ranges.push({ name: 'storage-slot', address: slot, size: 4, source: 'elf' });
  }
  for (const h of image.hooks ?? [])
    if (h.symbol.startsWith('storage_file_complete_step'))
      plan.hooks.push({ name: h.symbol, address: h.address, old: h.old, new: h.new });
  if (image.hooks && !plan.hooks.length) plan.missing.push('save hook words (storage_file_complete_step)');
  for (const h of plan.hooks) plan.ranges.push({ name: `hook ${h.name}`, address: h.address, size: 4, source: 'manifest' });
  return plan;
}

export interface FocusBytes {
  name: string;
  address: number;
  bytes: Uint8Array;
}

function wordIn(ranges: FocusBytes[], address: number | undefined): number | null {
  if (address === undefined) return null;
  for (const r of ranges) if (address >= r.address && address + 4 <= r.address + r.bytes.length) return u32(r.bytes, address - r.address);
  return null;
}
function textIn(ranges: FocusBytes[], name: string): string | null {
  const r = ranges.find((x) => x.name === name);
  if (!r) return null;
  const end = r.bytes.indexOf(0);
  return new TextDecoder().decode(r.bytes.subarray(0, end < 0 ? r.bytes.length : end));
}
const signed = (v: number | null) => (v === null ? null : v | 0);

/** FM_focusBkt_stop (enum stop_site, focus_bkt.c). */
export const STOP_SITES: Record<number, string> = {
  0: 'none',
  1: 'save post failed',
  2: 'not REC',
  3: 'camera busy 10 s',
  4: 'schedule failed',
  5: 'pressed, no file within 10 s',
  6: 'press refused',
  7: 'lens unmoved',
  8: 'at infinity',
  9: 'FRAMES done',
  10: 'release not allowed',
  11: 'check post failed',
};

export interface FocusDecoded {
  settings: Record<string, number | null>;
  series: Record<string, number | null>;
  stop_meaning: string;
  seen: string | null;
  held: string | null;
  after: string | null;
  counters: { saved: number | null; exposed: number | null; series_asked: number | null };
  prompt: { step: number | null; left: number | null; ready_frames: number | null; text: string | null; plan: string | null };
  ui: { focus_mode: number | null; manual: boolean | null; cont_mode: number | null; single: boolean | null };
  file_count: number | null;
  hooks: { name: string; word: string | null; installed: boolean | null }[];
}

export function decodeFocus(plan: FocusPlan, ranges: FocusBytes[]): FocusDecoded {
  const f = (s: string) => wordIn(ranges, plan.fields.get(s));
  const settings: Record<string, number | null> = {};
  for (const s of SETTINGS) settings[s] = signed(f(`FM_focusBkt_${s}`));
  const series: Record<string, number | null> = {};
  for (const s of SERIES) series[s] = signed(f(`FM_focusBkt_${s}`));
  const ui = plan.fields.get('ui_input_settings');
  const focus = ui === undefined ? null : wordIn(ranges, ui + FOCUS_FIRMWARE.focusMode);
  const cont = ui === undefined ? null : wordIn(ranges, ui + FOCUS_FIRMWARE.contMode);
  const fileRange = ranges.find((r) => r.name === 'file-count');
  const word = (name: string) => {
    const v = f(name);
    return v === null ? null : hex(v);
  };
  return {
    settings,
    series,
    stop_meaning: STOP_SITES[series.stop ?? -1] ?? '?',
    seen: word('FM_focusBkt_seen'),
    held: word('FM_focusBkt_held'),
    after: word('FM_focusBkt_after'),
    counters: { saved: f('count-saved'), exposed: f('count-exposed'), series_asked: f('count-series_asked') },
    prompt: {
      step: f('prompt_step'),
      left: f('left'),
      ready_frames: f('ready_frames'),
      text: textIn(ranges, 'FocusBkt_prompt'),
      plan: textIn(ranges, 'FocusBkt_plan_text'),
    },
    ui: { focus_mode: focus, manual: focus === null ? null : focus === 0, cont_mode: cont, single: cont === null ? null : cont === 0 },
    file_count: fileRange ? u32(fileRange.bytes, 0) : null,
    hooks: plan.hooks.map((h) => {
      const r = ranges.find((x) => x.name === `hook ${h.name}`);
      const w = r ? u32(r.bytes, 0) : null;
      return { name: h.name, word: w === null ? null : hex(w), installed: w === null ? null : w === h.new };
    }),
  };
}

const n = (v: number | null | boolean) => (v === null ? '?' : String(v));

export function focusLine(d: FocusDecoded): string {
  const hooks = d.hooks.map((h) => (h.installed === null ? '?' : h.installed ? 'ok' : `STOCK(${h.word})`)).join('/');
  return [
    `on=${n(d.settings.enabled)} mode=${n(d.settings.mode)} frames=${n(d.settings.frames)} guide=${n(d.settings.guide)}`,
    `fm=${n(d.ui.focus_mode)}${d.ui.manual ? '(MF)' : ''} cont=${n(d.ui.cont_mode)}`,
    `files=${n(d.file_count)} saved#=${n(d.counters.saved)} hooks=${hooks || '?'}`,
    `taken=${n(d.series.taken)} fired=${n(d.series.fired)} phase=${n(d.series.phase)} polls=${n(d.series.polls)}`,
    `stop=${n(d.series.stop)} seen=${d.seen ?? '?'} held=${d.held ?? '?'} move=${n(d.series.last_move)} pos=${n(d.series.last_position)}`,
    `left=${n(d.prompt.left)} "${d.prompt.text ?? '?'}"`,
  ].join(' ') + ` | ${d.stop_meaning}`;
}
