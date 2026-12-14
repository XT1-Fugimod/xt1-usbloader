// Stock references for hook verification: decoded firmware units and RAM dumps.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { HookWord, ModImage } from './image.ts';
import { XT1 } from './xt1.ts';
import { hex, parseNumber, sha256, u32, type Range } from './util.ts';

export interface StockBlock extends Range {
  name: string;
  file: string;
  bytes: Uint8Array;
}

export interface StockReference {
  /** Units decoded from FWUP0005.DAT (exact bytes the stock loader places in RAM). */
  units: StockBlock[];
  /** RAM captures of a running stock camera. Data words may legitimately differ. */
  dumps: StockBlock[];
  notes: string[];
}

function manifests(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) {
        if (depth < 3) walk(p, depth + 1);
      } else if (name === 'manifest.json') out.push(p);
    }
  };
  walk(dir, 0);
  return out;
}

/** Read an unpacked firmware directory (x70view .tools/firmware/xt1-552 layout). */
export function loadStockUnits(dir: string): StockBlock[] {
  const units = new Map<string, StockBlock>();
  for (const path of manifests(dir)) {
    const m = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (m.source_sha256 !== XT1.firmwareSha256)
      throw new Error(`${path}: decoded from another firmware file (${String(m.source_sha256)})`);
    for (const s of (m.sections as Record<string, unknown>[]) ?? []) {
      const name = String(s.name);
      if (units.has(name) || !s.file) continue;
      const file = basename(String(s.file).replaceAll('\\', '/'));
      const candidates = [join(dirname(path), file), join(dir, file)];
      const found = candidates.find((c) => existsSync(c));
      if (!found) continue;
      const bytes = new Uint8Array(readFileSync(found));
      if (sha256(bytes) !== s.sha256) throw new Error(`${found}: sha256 differs from ${path}`);
      units.set(name, { name, file: found, address: Number(s.address), size: bytes.length, bytes });
    }
  }
  return [...units.values()];
}

/** A RAM dump named like STOCK-ram-code-0x00840000-*.bin, or given as file@address. */
export function loadDump(spec: string): StockBlock {
  let file = spec;
  let address: number | undefined;
  const at = spec.lastIndexOf('@');
  if (at > 2) {
    file = spec.slice(0, at);
    address = parseNumber(spec.slice(at + 1));
  } else {
    const m = /0x([0-9a-fA-F]{8})/.exec(basename(spec));
    if (m) address = parseInt(m[1], 16);
  }
  if (address === undefined) throw new Error(`${spec}: give the dump address as file@0xADDRESS`);
  const bytes = new Uint8Array(readFileSync(file));
  return { name: basename(file), file, address, size: bytes.length, bytes };
}

export function wordAt(blocks: StockBlock[], address: number): { block: StockBlock; value: number } | undefined {
  const block = blocks.find((b) => address >= b.address && address + 4 <= b.address + b.size);
  return block ? { block, value: u32(block.bytes, address - block.address) } : undefined;
}

export type HookVerdict = 'ok' | 'mismatch' | 'unchecked';

export interface HookCheck {
  hook: HookWord;
  stock: HookVerdict;
  stockUnit?: string;
  stockValue?: number;
  /** Data words differing in a running dump are warnings, code words are failures. */
  dump: HookVerdict;
  dumpName?: string;
  dumpValue?: number;
  /** The image's patched stream holds `new` at this address. */
  imageNew: HookVerdict;
}

export interface HookReport {
  checks: HookCheck[];
  failures: string[];
  warnings: string[];
  byPhase: Record<string, { total: number; stockOk: number; dumpOk: number; dumpMismatch: number; unchecked: number }>;
  /** Image stream sections equal stock except at hook words. */
  sections: { name: string; compared: boolean; extraDiffs: number; firstExtra?: string }[];
}

const isCode = (h: HookWord): boolean => h.siteKind === 'code';

export function verifyHooks(image: ModImage, stock: StockReference): HookReport {
  const failures: string[] = [];
  const warnings: string[] = [];
  const sectionFiles = image.sections
    .filter((s) => s.file)
    .map((s) => ({ name: s.name, address: s.address, size: s.size, file: s.file as string, bytes: readFileSync(join(image.dir, s.file as string)) }));
  const checks: HookCheck[] = image.hooks.map((hook) => {
    const check: HookCheck = { hook, stock: 'unchecked', dump: 'unchecked', imageNew: 'unchecked' };
    const s = wordAt(stock.units, hook.address);
    if (s) {
      check.stockUnit = s.block.name;
      check.stockValue = s.value;
      check.stock = s.value === hook.old ? 'ok' : 'mismatch';
      if (check.stock === 'mismatch')
        failures.push(`${hex(hook.address)} ${hook.symbol}: stock ${s.block.name} holds ${hex(s.value)}, hook old is ${hex(hook.old)}`);
    }
    const d = wordAt(stock.dumps, hook.address);
    if (d) {
      check.dumpName = d.block.name;
      check.dumpValue = d.value;
      check.dump = d.value === hook.old ? 'ok' : 'mismatch';
      if (check.dump === 'mismatch') {
        const msg = `${hex(hook.address)} ${hook.symbol} (${hook.siteKind}): RAM dump ${d.block.name} holds ${hex(d.value)}, hook old is ${hex(hook.old)}`;
        (isCode(hook) ? failures : warnings).push(msg);
      }
    }
    const sec = sectionFiles.find((f) => hook.address >= f.address && hook.address + 4 <= f.address + f.bytes.length);
    if (sec) {
      const v = new DataView(sec.bytes.buffer, sec.bytes.byteOffset).getUint32(hook.address - sec.address, true);
      check.imageNew = v === hook.new ? 'ok' : 'mismatch';
      if (check.imageNew === 'mismatch') failures.push(`${hex(hook.address)}: image section ${sec.name} holds ${hex(v)}, hook new is ${hex(hook.new)}`);
    }
    if (check.stock === 'unchecked' && check.dump === 'unchecked')
      failures.push(`${hex(hook.address)} ${hook.symbol}: no stock unit nor RAM dump covers this word`);
    return check;
  });
  const byPhase: HookReport['byPhase'] = {};
  for (const c of checks) {
    const p = (byPhase[c.hook.phase] ??= { total: 0, stockOk: 0, dumpOk: 0, dumpMismatch: 0, unchecked: 0 });
    p.total++;
    if (c.stock === 'ok') p.stockOk++;
    if (c.dump === 'ok') p.dumpOk++;
    if (c.dump === 'mismatch') p.dumpMismatch++;
    if (c.stock === 'unchecked') p.unchecked++;
  }
  const hookSet = new Set(image.hooks.map((h) => h.address));
  const sections = sectionFiles.map((f) => {
    const unit = stock.units.find((u) => u.name === f.name && u.address === f.address && u.size === f.bytes.length);
    if (!unit) return { name: f.name, compared: false, extraDiffs: 0 };
    let extraDiffs = 0;
    let firstExtra: string | undefined;
    for (let o = 0; o + 4 <= f.bytes.length; o += 4) {
      if (hookSet.has(f.address + o)) continue;
      if (f.bytes[o] !== unit.bytes[o] || f.bytes[o + 1] !== unit.bytes[o + 1] || f.bytes[o + 2] !== unit.bytes[o + 2] || f.bytes[o + 3] !== unit.bytes[o + 3]) {
        extraDiffs++;
        firstExtra ??= hex(f.address + o);
      }
    }
    if (extraDiffs)
      failures.push(`image section ${f.name} differs from stock at ${extraDiffs} non-hook word(s), first ${firstExtra}: the hook table does not describe the whole patch`);
    return { name: f.name, compared: true, extraDiffs, firstExtra };
  });
  for (const f of sectionFiles)
    if (!sections.find((s) => s.name === f.name)?.compared) warnings.push(`image section ${f.name}: no stock unit to compare with`);
  return { checks, failures, warnings, byPhase, sections };
}
