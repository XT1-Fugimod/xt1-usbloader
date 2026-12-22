// The 'shutter' watch set: openfugaku-tools #1465 (the proposed S1/S2 wiring for
// the X-T1), read only.
// GPIO layout: base 0xfff89000, 0x40 per port, word 5 = input levels. The same
// class of read (4-byte GPIO input word through readSinglePacket) already ran
// on the camera in bridge-facts (0xfff893d4 = port 15 word 5, card detect).
// Every MMIO range here is one 4-byte read; nothing is written.
import { hex, u32 } from './util.ts';

export const SHUTTER_FIRMWARE = {
  /** Port 0 inputs: S1 bit 2, S2 bit 3 (proposed wiring, to confirm); AE-L bit 10, Fn1 bit 11 as references. */
  port0: 0xfff89014,
  /** Port 3 inputs: PLAY bit 2, VIEW MODE bit 10 (references). */
  port3: 0xfff890d4,
  /** Lens mirror word (uncached alias of 0xa00c0): 0x16 with a lens. */
  lensMirror: 0x400a00c0,
  lensPresent: 0x16,
  /** Release readiness result 0xb6df4c and its guard 0xb6df50 (uncached alias): 2 / 1 in REC with a lens. */
  readiness: 0x40b6df4c,
  readinessReady: 2,
  guardSet: 1,
} as const;

/** Input bits, all active low (1 released, 0 pressed): the test confirms it for each. */
export const SHUTTER_BUTTONS = [
  { name: 'S1', port: 0, bit: 2 },
  { name: 'S2', port: 0, bit: 3 },
  { name: 'AE-L', port: 0, bit: 10 },
  { name: 'Fn1', port: 0, bit: 11 },
  { name: 'PLAY', port: 3, bit: 2 },
  { name: 'VIEW', port: 3, bit: 10 },
] as const;

const F = SHUTTER_FIRMWARE;

export interface ShutterRange {
  name: string;
  address: number;
  size: number;
  source: string;
}

export interface ShutterPlan {
  ranges: ShutterRange[];
  fields: Map<string, number>;
  missing: string[];
}

export function shutterPlan(): ShutterPlan {
  return {
    ranges: [
      { name: 'gpio-port0-in', address: F.port0, size: 4, source: 'firmware' },
      { name: 'gpio-port3-in', address: F.port3, size: 4, source: 'firmware' },
      { name: 'lens-mirror', address: F.lensMirror, size: 4, source: 'firmware' },
      { name: 'release-readiness', address: F.readiness, size: 8, source: 'firmware' },
    ],
    fields: new Map(),
    missing: [],
  };
}

export type ButtonState = 'pressed' | 'released';

export interface ShutterDecoded {
  port0: string | null;
  port3: string | null;
  buttons: Record<string, ButtonState | null>;
  /** S1 and S2 together: idle, half (S1 only), full (both), or S2-only (wiring not as expected). */
  shutter: 'idle' | 'half' | 'full' | 'S2-only' | null;
  lens_mirror: string | null;
  lens_present: boolean | null;
  readiness: number | null;
  guard: number | null;
  ready: boolean | null;
}

export interface ShutterBytes {
  name: string;
  address: number;
  bytes: Uint8Array;
}

function word(ranges: ShutterBytes[], name: string, offset = 0): number | null {
  const r = ranges.find((x) => x.name === name);
  return r && offset + 4 <= r.bytes.length ? u32(r.bytes, offset) : null;
}

/** Active low: a 0 bit is a pressed button. */
export function buttonState(port: number | null, bit: number): ButtonState | null {
  if (port === null) return null;
  return (port >>> bit) & 1 ? 'released' : 'pressed';
}

export function decodeShutter(ranges: ShutterBytes[]): ShutterDecoded {
  const p0 = word(ranges, 'gpio-port0-in');
  const p3 = word(ranges, 'gpio-port3-in');
  const buttons: Record<string, ButtonState | null> = {};
  for (const b of SHUTTER_BUTTONS) buttons[b.name] = buttonState(b.port === 0 ? p0 : p3, b.bit);
  const s1 = buttons.S1;
  const s2 = buttons.S2;
  const lens = word(ranges, 'lens-mirror');
  const readiness = word(ranges, 'release-readiness');
  const guard = word(ranges, 'release-readiness', 4);
  return {
    port0: p0 === null ? null : hex(p0),
    port3: p3 === null ? null : hex(p3),
    buttons,
    shutter: s1 === null || s2 === null
      ? null
      : s1 === 'released' && s2 === 'released'
        ? 'idle'
        : s1 === 'pressed' && s2 === 'released'
          ? 'half'
          : s1 === 'pressed'
            ? 'full'
            : 'S2-only',
    lens_mirror: lens === null ? null : hex(lens),
    lens_present: lens === null ? null : lens === F.lensPresent,
    readiness,
    guard,
    ready: readiness === null || guard === null ? null : readiness === F.readinessReady && guard === F.guardSet,
  };
}

/** One line: pressed buttons in capitals, raw port words, lens and readiness. */
export function shutterLine(d: ShutterDecoded): string {
  const buttons = SHUTTER_BUTTONS.map((b) => {
    const s = d.buttons[b.name];
    return `${b.name}=${s === null ? '?' : s === 'pressed' ? 'DOWN' : 'up'}`;
  }).join(' ');
  return [
    `${(d.shutter ?? '?').toUpperCase()} ${buttons}`,
    `p0=${d.port0 ?? '?'} p3=${d.port3 ?? '?'}`,
    `lens=${d.lens_mirror ?? '?'}${d.lens_present === false ? ' (no lens?)' : ''} ready=${d.readiness ?? '?'}/${d.guard ?? '?'}${d.ready ? ' ok' : ''}`,
  ].join(' | ');
}
