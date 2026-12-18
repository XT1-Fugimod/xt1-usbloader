// Parse an x70view image directory (manifest.json, region-*.bin, mods.elf).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readElfSymbols } from './elf.ts';
import { XT1 } from './xt1.ts';
import { contains, hex, overlaps, parseNumber, sha256, type Range } from './util.ts';

export interface HookWord {
  address: number;
  old: number;
  new: number;
  kind: string;
  phase: string;
  siteKind: string;
  mod: string;
  symbol: string;
}

export interface Region extends Range {
  name: string;
  file: string;
  bytes: Uint8Array;
  sha256: string;
  /** Zero-initialised at runtime (BSS spill): the file must be all zeros. */
  zeroInit: boolean;
  /** Offsets of .text and .rodata: what init leaves unchanged. */
  immutable: Range[];
}

export interface EventRange {
  start: number;
  stop: number;
  records: number;
  /** Logging phase argument x70mod_run_boot_range expects (0/1/2). */
  phase: number;
}

export interface InitPlan {
  /** x70mod_init_early_call: clears the spill BSS, then FM_BootSettings. */
  earlyCall: number;
  runBootRange: number;
  settings: EventRange;
  screenOn: EventRange;
  background: EventRange;
  bootScreenOnDone: number;
  initsLateState: number;
  stackPeak: number;
  stackOverflows: number;
  stackRefused: number;
}

export interface StreamSection extends Range {
  name: string;
  file: string | null;
  sha256: string;
  changed: boolean;
}

export interface ModImage {
  dir: string;
  target: string;
  firmwareSha256: string;
  builtUtc: string;
  mods: string[];
  regions: Region[];
  hooks: HookWord[];
  sections: StreamSection[];
  init: InitPlan;
  symbols: Map<string, number>;
  /** Identity of what this tool uploads and patches: region bytes + hook table. */
  imageSha256: string;
  warnings: string[];
}

type Json = Record<string, unknown>;

const SUBSCRIBER_RECORD = 16;

function eventRange(symbols: Map<string, number>, event: string, phase: number): EventRange {
  const start = symbols.get(`__start_fm_ev_${event}`);
  const stop = symbols.get(`__stop_fm_ev_${event}`);
  if (start === undefined || stop === undefined) throw new Error(`mods.elf has no ${event} subscriber table`);
  if (stop < start || (stop - start) % SUBSCRIBER_RECORD) throw new Error(`bad ${event} subscriber table`);
  return { start, stop, records: (stop - start) / SUBSCRIBER_RECORD, phase };
}

function need(symbols: Map<string, number>, name: string): number {
  const v = symbols.get(name);
  if (v === undefined) throw new Error(`mods.elf lacks ${name}`);
  return v;
}

/** Canonical hook-table text, hashed into imageSha256. */
export function hookTableText(hooks: HookWord[]): string {
  return hooks.map((h) => `${hex(h.address)} ${hex(h.old)} ${hex(h.new)} ${h.phase}`).join('\n');
}

/** Region containing [address, address+size), through the uncached alias too. */
export function regionOf(regions: Region[], address: number, size = 4): Region | undefined {
  const a = address >= XT1.uncachedAlias && address < 0x80000000 ? address - XT1.uncachedAlias : address;
  return regions.find((r) => contains(r, { address: a, size }));
}

export function loadImage(dir: string): ModImage {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Json;
  const warnings: string[] = [];
  const target = String(manifest.target);
  const firmwareSha256 = String(manifest.firmware_sha256);
  if (target !== 'xt1-552') throw new Error(`image target is ${target}, not xt1-552`);
  if (firmwareSha256 !== XT1.firmwareSha256) throw new Error('image built for another firmware file');
  if (manifest.mode !== 'image') warnings.push(`manifest mode is ${String(manifest.mode)}, expected image`);

  const declared = manifest.region as Json;
  const declaredRange = { address: parseNumber(declared.address as string), size: parseNumber(declared.size as string) };
  const regions: Region[] = [];
  for (const row of manifest.regions as Json[]) {
    const file = String(row.file);
    const bytes = new Uint8Array(readFileSync(join(dir, file)));
    const digest = sha256(bytes);
    if (digest !== row.sha256) throw new Error(`${file}: sha256 ${digest} differs from manifest`);
    if (bytes.length !== Number(row.size)) throw new Error(`${file}: size differs from manifest`);
    const zeroInit = row.initialization === 'runtime-zero';
    if (zeroInit && bytes.some((b) => b !== 0)) throw new Error(`${file}: runtime-zero region is not all zeros`);
    regions.push({
      name: String(row.name ?? file),
      file,
      address: parseNumber(row.address as string),
      size: bytes.length,
      bytes,
      sha256: digest,
      zeroInit,
      immutable: ((row.sections as Json[]) ?? [])
        .filter((x) => x.name === '.text' || x.name === '.rodata')
        .map((x) => ({ address: Number(x.offset), size: Number(x.size) })),
    });
  }
  const main = regions.find((r) => r.address === declaredRange.address);
  if (!main) throw new Error('manifest.region is not among manifest.regions');
  if (!contains(declaredRange, main)) throw new Error('main region exceeds its declared size');
  for (const r of regions)
    if (r.address >= XT1.spillStart && r.address + r.size > XT1.spillEnd)
      throw new Error(`${r.name} ends at ${hex(r.address + r.size)}, past ${hex(XT1.spillEnd)}: the camera dropped USB there; rebuild with a smaller spill region`);
  for (const a of regions)
    for (const b of regions) if (a !== b && overlaps(a, b)) throw new Error(`regions ${a.name} and ${b.name} overlap`);
  for (const r of regions)
    if (!XT1.provenRam.some((p) => contains(p, r)))
      throw new Error(`${r.name} (${hex(r.address)}..${hex(r.address + r.size)}) is outside the RAM proven free on the camera; prove it with probe --candidates, then add it to XT1.provenRam`);

  const hooks: HookWord[] = (manifest.words as Json[]).map((w) => ({
    address: parseNumber(w.address as string),
    old: parseNumber(w.old as string),
    new: parseNumber(w.new as string),
    kind: String(w.kind),
    phase: String(w.phase),
    siteKind: String(w.site_kind),
    mod: String(w.mod),
    symbol: String(w.symbol ?? w.name ?? ''),
  }));
  const seen = new Set<number>();
  const scratch: Range[] = [
    { address: XT1.stubAddress, size: XT1.stubCapacity },
    { address: XT1.paramAddress, size: XT1.paramCapacity },
    { address: XT1.signatureAddress, size: 8 },
    { address: XT1.vtableSlot, size: 4 },
  ];
  for (const h of hooks) {
    if (h.address % 4) throw new Error(`hook ${hex(h.address)} is not word aligned`);
    if (seen.has(h.address)) throw new Error(`hook ${hex(h.address)} is duplicated`);
    seen.add(h.address);
    if (regionOf(regions, h.address)) throw new Error(`hook ${hex(h.address)} lies inside the image`);
    if (scratch.some((s) => overlaps(s, { address: h.address, size: 4 })))
      throw new Error(`hook ${hex(h.address)} touches the loader scratch or the vtable slot`);
    if (!['startup', 'main', 'overlays'].includes(h.phase)) throw new Error(`hook ${hex(h.address)} has phase ${h.phase}`);
  }

  const { symbols, ambiguous } = readElfSymbols(new Uint8Array(readFileSync(join(dir, 'mods.elf'))));
  for (const row of (manifest.symbols as Json[]) ?? []) {
    const name = String(row.name);
    if (ambiguous.has(name)) continue;
    const elf = symbols.get(name);
    if (elf !== undefined && elf !== parseNumber(row.address as string))
      throw new Error(`symbol ${name}: mods.elf ${hex(elf)} differs from manifest ${String(row.address)}`);
  }
  const init: InitPlan = {
    earlyCall: need(symbols, 'x70mod_init_early_call'),
    runBootRange: need(symbols, 'x70mod_run_boot_range'),
    settings: eventRange(symbols, 'FM_BootSettings', 0),
    screenOn: eventRange(symbols, 'FM_BootScreenOn', 1),
    background: eventRange(symbols, 'FM_BootBackground', 2),
    bootScreenOnDone: need(symbols, 'x70mod_boot_screen_on_done'),
    initsLateState: need(symbols, 'x70mod_inits_late_state'),
    stackPeak: need(symbols, 'x70mod_init_stack_peak'),
    stackOverflows: need(symbols, 'x70mod_init_stack_overflows'),
    stackRefused: need(symbols, 'x70mod_init_stack_refused'),
  };
  if (!symbols.has('x70mod_clear_spill_bss'))
    warnings.push('image has no x70mod_clear_spill_bss: the early call will not clear the spill BSS');
  for (const [name, address] of Object.entries(init)) {
    if (typeof address !== 'number') continue;
    if (!regionOf(regions, address)) throw new Error(`${name} ${hex(address)} lies outside the image`);
  }
  for (const [name, r] of [['settings', init.settings], ['screenOn', init.screenOn], ['background', init.background]] as const)
    if (!regionOf(regions, r.start, Math.max(4, r.stop - r.start))) throw new Error(`${name} table lies outside the image`);
  const counts = new Map<string, number>();
  for (const row of (manifest.inits as Json[]) ?? []) counts.set(String(row.event), (counts.get(String(row.event)) ?? 0) + 1);
  for (const [event, r] of [['FM_BootSettings', init.settings], ['FM_BootScreenOn', init.screenOn], ['FM_BootBackground', init.background]] as const)
    if ((counts.get(event) ?? 0) !== r.records)
      warnings.push(`${event}: ${r.records} records in mods.elf, ${counts.get(event) ?? 0} inits in manifest`);
  if (manifest.live_safe === false)
    warnings.push(`manifest live_safe=false (${(manifest.live_safe_reasons as string[] | undefined)?.join('; ')}): the image was built to be patched before boot`);

  const sections: StreamSection[] = Object.entries((manifest.sections as Record<string, Json>) ?? {}).map(([name, s]) => ({
    name,
    address: Number(s.address),
    size: Number(s.size),
    file: s.file ? String(s.file) : null,
    sha256: String(s.sha256),
    changed: Boolean(s.changed),
  }));

  const imageSha256 = sha256(
    new TextEncoder().encode(regions.map((r) => `${hex(r.address)} ${r.sha256}`).join('\n') + '\n' + hookTableText(hooks)),
  );
  return {
    dir,
    target,
    firmwareSha256,
    builtUtc: String(manifest.built_utc ?? ''),
    mods: ((manifest.mods as Json[]) ?? []).map((m) => String(m.name)),
    regions,
    hooks,
    sections,
    init,
    symbols,
    imageSha256,
    warnings,
  };
}
