// A small synthetic image and stock firmware for offline tests.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookWord, ModImage, Region } from '../image.ts';
import { Memory } from '../session.ts';
import { imageCallModel, SimCamera } from '../sim.ts';
import type { StockBlock } from '../stock.ts';
import { StageLog } from '../journal.ts';
import type { Context } from '../stages.ts';
import { sha256 } from '../util.ts';

export const MAIN = 0x01d40000;
export const SPILL = 0x3ff78000; // inside XT1.provenRam (0x3ff0d000.. is the REC/S1 DMA zone)
export const CODE_BASE = 0x00800000;

export function stockCode(): StockBlock {
  const bytes = new Uint8Array(0x1000);
  const v = new DataView(bytes.buffer);
  for (let i = 0; i < bytes.length; i += 4) v.setUint32(i, (0xe1a00000 + i) >>> 0, true);
  return { name: 'stream-test', file: 'memory', address: CODE_BASE, size: bytes.length, bytes };
}

const word = (address: number, phase: string, newValue: number, siteKind = 'code'): HookWord => {
  const old = (0xe1a00000 + (address - CODE_BASE)) >>> 0;
  return { address, old, new: newValue, kind: 'bl', phase, siteKind, mod: 'test', symbol: `site_${address.toString(16)}` };
};

export function fixtureImage(): ModImage {
  const main = new Uint8Array(0x2000);
  for (let i = 0; i < 0x1000; i++) main[i] = (i * 7) & 0xff; // .text
  const regions: Region[] = [
    { name: 'main', file: 'main.bin', address: MAIN, size: main.length, bytes: main, sha256: sha256(main), zeroInit: false, immutable: [{ address: 0, size: 0x1000 }] },
    { name: 'spill', file: 'spill.bin', address: SPILL, size: 0x800, bytes: new Uint8Array(0x800), sha256: sha256(new Uint8Array(0x800)), zeroInit: true, immutable: [] },
  ];
  const hooks = [
    word(CODE_BASE + 0x10, 'startup', 0xeb000001),
    word(CODE_BASE + 0x20, 'startup', 0x00000005, 'data-word'),
    word(CODE_BASE + 0x100, 'main', 0xeb000002),
    word(CODE_BASE + 0x800, 'overlays', 0xeb000003),
  ];
  return {
    dir: mkdtempSync(join(tmpdir(), 'usbloader-fixture-')),
    target: 'xt1-552',
    firmwareSha256: 'test',
    builtUtc: '',
    mods: ['test'],
    regions,
    hooks,
    sections: [],
    init: {
      earlyCall: MAIN + 0x100,
      runBootRange: MAIN + 0x200,
      settings: { start: MAIN + 0x800, stop: MAIN + 0x840, records: 4, phase: 0 },
      screenOn: { start: MAIN + 0x840, stop: MAIN + 0x860, records: 2, phase: 1 },
      background: { start: MAIN + 0x860, stop: MAIN + 0x870, records: 1, phase: 2 },
      bootScreenOnDone: MAIN + 0x1800,
      initsLateState: 0x40000000 + MAIN + 0x1900,
      stackPeak: MAIN + 0x1904,
      stackOverflows: MAIN + 0x1908,
      stackRefused: MAIN + 0x190c,
    },
    symbols: new Map(),
    imageSha256: 'fixture-' + Math.random().toString(16).slice(2),
    warnings: [],
  };
}

export function fixtureContext(image = fixtureImage()): { ctx: Context; sim: SimCamera; logDir: string } {
  const sim = new SimCamera([stockCode()], imageCallModel(image.init, [{ start: SPILL, end: SPILL + 0x800 }]));
  const logDir = mkdtempSync(join(tmpdir(), 'usbloader-logs-'));
  const ctx: Context = { image, memory: new Memory(sim), log: new StageLog('test'), logDir };
  return { ctx, sim, logDir };
}

/** A fresh Memory and log on the same camera and journal, as a new CLI run would get. */
export function nextRun(ctx: Context, sim: SimCamera, stage: string): Context {
  return { ...ctx, memory: new Memory(sim), log: new StageLog(stage) };
}
