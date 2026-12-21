// The camera stages. Each one runs alone, logs to JSON and leaves vtable[3]
// and the debug flag as it found them.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HookWord, ModImage, Region } from './image.ts';
import { readJournal, writeJournal, type Journal, type StageLog } from './journal.ts';
import { allowScratch, ensureDebug, Memory, runStub, type StubRun } from './session.ts';
import { DEFAULT_LAYOUT, Op, PARAM_MAGIC, STUB_CODE, type StubLayout, type StubOp } from './stub.ts';
import { XT1, toUncached } from './xt1.ts';
import { equalBytes, firstDifference, hex, sha256, u32, type Range } from './util.ts';

export interface Context {
  image: ModImage;
  memory: Memory;
  log: StageLog;
  logDir: string;
  layout?: StubLayout;
  progress?: (line: string) => void;
}

const layoutOf = (ctx: Context): StubLayout => ctx.layout ?? DEFAULT_LAYOUT;

async function withDebug<T>(ctx: Context, body: () => Promise<T>): Promise<T> {
  const restore = await ensureDebug(ctx.memory.session, ctx.log.trace);
  try {
    return await body();
  } finally {
    await restore();
  }
}

function progressReporter(ctx: Context, label: string, total: number): (done: number) => void {
  let last = -1;
  return (done) => {
    const pct = Math.floor((done / total) * 100);
    if (pct !== last && pct % 10 === 0) {
      last = pct;
      ctx.progress?.(`${label} ${pct}%`);
    }
  };
}

function allowImage(ctx: Context): void {
  for (const r of ctx.image.regions) {
    ctx.memory.allow({ address: r.address, size: r.size, why: `image ${r.name}` });
    ctx.memory.allow({ address: toUncached(r.address), size: r.size, why: `image ${r.name} (uncached alias)` });
  }
}

// ── hook word state ─────────────────────────────────────────────────────────

export type WordState = 'old' | 'new' | 'other';

export interface HookState {
  hook: HookWord;
  value: number;
  state: WordState;
}

async function readHookStates(ctx: Context, hooks: HookWord[]): Promise<HookState[]> {
  const out: HookState[] = [];
  for (const hook of hooks) {
    const value = await ctx.memory.read32(hook.address);
    out.push({ hook, value, state: value === hook.new ? 'new' : value === hook.old ? 'old' : 'other' });
  }
  // A hook with old == new reads as 'new': it is both, and needs no write.
  return out;
}

const countStates = (states: HookState[]) => ({
  old: states.filter((s) => s.state === 'old').length,
  new: states.filter((s) => s.state === 'new').length,
  other: states.filter((s) => s.state === 'other').length,
});

// ── probe ───────────────────────────────────────────────────────────────────

/** Extra read-only ranges probe snapshots (read-only checks, README step 1). */
export const WATCH: readonly { name: string; address: number; size: number }[] = [
  { name: 'backup-store', address: 0x00c27d64, size: 0x1000 },        // NVRAM image (settings)
  { name: 'flash-dma-dest', address: 0xfff528a4, size: 4 },          // MMIO: 4-byte reads only
  { name: 'flash-dma-count', address: 0xfff528a8, size: 4 },
  { name: 'config-pointer', address: 0x00c285bc, size: 4 },           // expect 0x41edd800
  { name: 'buffer-pointers', address: 0x00b6ce10, size: 12 },        // buffers above the mod region
  { name: 'rec-dma-state', address: 0x015d12e4, size: 4 },           // non-zero once REC DMA ran
  { name: 'main-tail', address: 0x01ec8000, size: 0x1ed5800 - 0x1ec8000 }, // margin below 0x1ed5800
  { name: 'rec-dma-zone', address: 0x3ff0c000, size: 0x3ff78000 - 0x3ff0c000 }, // known REC/S1 DMA target
  { name: 'dram-high', address: 0x3ff80000, size: 248 },             // compare with dram-low:
  { name: 'dram-low', address: 0x1ff80000, size: 248 },              // equal => 512 MiB alias
  { name: 'code-alias-512m', address: 0x20840000, size: 248 },       // equals code at 0x00840000 => 512 MiB wrap
  { name: 'code-base', address: 0x00840000, size: 248 },
];

/** RAM candidates for more mod space (offline scan, 2026-12-18). Read-only;
 *  a range is free only if a later probe is byte-identical after camera use. */
export const RAM_CANDIDATES: readonly { name: string; address: number; size: number }[] = [
  { name: 'cand-located-0', address: 0x004d0000, size: 0x30000 },     // upstream target region, cold boot to REC
  { name: 'cand-post-bss', address: 0x0193b000, size: 0x5000 },       // after section 5 BSS
  { name: 'cand-pre-text', address: 0x022fd800, size: 0xe0000 },      // config end .. text raster
  { name: 'cand-ovl-gap0', address: 0x01a8a000, size: 0x16000 },      // overlay arena padding, expect 0x00
  { name: 'cand-ovl-gap2', address: 0x01abe000, size: 0x2000 },
  { name: 'cand-ovl-tail', address: 0x01d3e000, size: 0x2000 },
  { name: 'cand-0600000', address: 0x00600000, size: 0x120000 },    // emulator: untouched power-on..REC (#4149)
];

export interface ProbeOptions {
  /** Read only every Nth packet (1 = everything). */
  stride: number;
  /** Also snapshot RAM_CANDIDATES. */
  candidates?: boolean;
  /** Directory of a previous probe's snapshots to compare with. */
  previous?: string;
  hooks: boolean;
}

export interface RangeReport {
  name: string;
  address: string;
  size: number;
  packets: number;
  sha256: string;
  zeroBytes: number;
  ffBytes: number;
  matchesImage: boolean;
  verdict: string;
  previous?: string;
}

export function verdictOf(bytes: Uint8Array, image: Uint8Array | null): string {
  if (image && equalBytes(bytes, image)) return 'holds the image';
  if (bytes.length >= 4 && u32(bytes, 0) === STUB_CODE[0]) return 'holds a usbloader stub from an earlier run';
  if (bytes.length >= 4 && u32(bytes, 0) === PARAM_MAGIC) return 'holds a usbloader parameter block from an earlier run';
  if (bytes.every((b) => b === 0)) return 'untouched (all 0x00)';
  if (bytes.every((b) => b === 0xff)) return 'untouched (all 0xFF)';
  return 'MIXED CONTENT: the firmware may be using this range';
}

export async function probe(ctx: Context, opts: ProbeOptions): Promise<Record<string, unknown>> {
  return withDebug(ctx, async () => {
    const layout = layoutOf(ctx);
    const snapDir = join(ctx.logDir, 'snapshots', ctx.log.startedAt.toISOString().replaceAll(':', '-').replace(/\..*/, ''));
    mkdirSync(snapDir, { recursive: true });
    const ranges: { name: string; range: Range; image: Region | null }[] = [
      ...ctx.image.regions.map((r) => ({ name: r.name, range: { address: r.address, size: r.size }, image: r })),
      { name: 'stub-scratch', range: { address: layout.stub, size: XT1.stubCapacity }, image: null },
      { name: 'param-scratch', range: { address: layout.param, size: XT1.paramCapacity }, image: null },
      { name: 'signature', range: { address: layout.signature, size: 8 }, image: null },
      // Read-only watch ranges from our memory-region audit: they are
      // snapshotted so a later probe (--previous) shows what the firmware changed.
      ...WATCH.map((w) => ({ name: w.name, range: { address: w.address, size: w.size }, image: null })),
      ...(opts.candidates ? RAM_CANDIDATES : []).map((w) => ({ name: w.name, range: { address: w.address, size: w.size }, image: null })),
    ];
    const reports: RangeReport[] = [];
    for (const { name, range, image } of ranges) {
      const bytes = new Uint8Array(range.size);
      const sampled = opts.stride > 1;
      let packets = 0;
      const report = progressReporter(ctx, `probe ${name}`, range.size);
      for (let off = 0, i = 0; off < range.size; off += XT1.maxRead, i++) {
        if (sampled && i % opts.stride) continue;
        const n = Math.min(XT1.maxRead, range.size - off);
        bytes.set(await ctx.memory.read(range.address + off, n), off);
        packets++;
        report(off + n);
      }
      const file = join(snapDir, `${hex(range.address)}.bin`);
      writeFileSync(file, bytes);
      const imageBytes = image ? (image.zeroInit ? new Uint8Array(image.size) : image.bytes) : null;
      const r: RangeReport = {
        name,
        address: hex(range.address),
        size: range.size,
        packets,
        sha256: sha256(bytes),
        zeroBytes: bytes.filter((b) => b === 0).length,
        ffBytes: bytes.filter((b) => b === 0xff).length,
        matchesImage: !sampled && !!imageBytes && equalBytes(bytes, imageBytes),
        verdict: sampled ? `sampled 1/${opts.stride}: ${verdictOf(bytes, null)}` : verdictOf(bytes, imageBytes),
      };
      if (opts.previous) {
        const prev = join(opts.previous, `${hex(range.address)}.bin`);
        if (existsSync(prev)) {
          const p = new Uint8Array(readFileSync(prev));
          const d = firstDifference(p, bytes);
          r.previous = d < 0 ? 'identical to previous probe' : `CHANGED since previous probe, first at ${hex(range.address + d)}`;
        } else r.previous = 'no previous snapshot';
      }
      reports.push(r);
    }
    const slot = await ctx.memory.read32(XT1.vtableSlot);
    const result: Record<string, unknown> = {
      snapshots: snapDir,
      ranges: reports,
      vtableSlot: { value: hex(slot), stock: slot === XT1.stockFn },
      packetsRead: ctx.memory.packetsRead,
    };
    if (opts.hooks) {
      const states = await readHookStates(ctx, ctx.image.hooks);
      result.hooks = {
        ...countStates(states),
        other: states.filter((s) => s.state === 'other').map((s) => `${hex(s.hook.address)}=${hex(s.value)} (old ${hex(s.hook.old)})`),
      };
    }
    return result;
  });
}

// ── upload ──────────────────────────────────────────────────────────────────

export interface UploadOptions {
  skipSpill: boolean;
}

export async function upload(ctx: Context, opts: UploadOptions): Promise<Record<string, unknown>> {
  return withDebug(ctx, async () => {
    allowImage(ctx);
    const journal = readJournal(ctx.logDir, ctx.image.imageSha256);
    // Never rewrite the image under live hooks: they branch into it.
    const states = await readHookStates(ctx, ctx.image.hooks.filter((h) => h.old !== h.new));
    const live = states.filter((s) => s.state === 'new');
    if (live.length) throw new Error(`${live.length} hook(s) are installed (first ${hex(live[0].hook.address)}): run unhook first`);
    const regions: Record<string, unknown>[] = [];
    for (const r of ctx.image.regions) {
      if (r.zeroInit && opts.skipSpill) {
        regions.push({ name: r.name, address: hex(r.address), skipped: true });
        continue;
      }
      const data = r.zeroInit ? new Uint8Array(r.size) : r.bytes;
      ctx.progress?.(`upload ${r.name} ${hex(r.address)} ${r.size} bytes`);
      await ctx.memory.write(r.address, data, progressReporter(ctx, `write ${r.name}`, r.size));
      const back = await ctx.memory.read(r.address, r.size, progressReporter(ctx, `readback ${r.name}`, r.size));
      const digest = sha256(back);
      const d = firstDifference(back, data);
      ctx.log.trace('region-uploaded', { name: r.name, sha256: digest, firstDifference: d });
      if (d >= 0) throw new Error(`${r.name}: readback differs at ${hex(r.address + d)}`);
      regions.push({ name: r.name, address: hex(r.address), size: r.size, sha256: digest });
    }
    journal.upload = { at: new Date().toISOString(), regions: regions.map((r) => ({ address: String(r.address), sha256: String(r.sha256 ?? 'skipped') })) };
    delete journal.init;
    delete journal.hooks;
    writeJournal(ctx.logDir, journal);
    return { regions, packetsWritten: ctx.memory.packetsWritten, packetsRead: ctx.memory.packetsRead };
  });
}

// ── gates ───────────────────────────────────────────────────────────────────

/**
 * The journal says the image was uploaded, and a sample of packets still
 * matches it. Once init has run, only .text and .rodata are compared: data,
 * BSS and the spill region are live.
 */
async function requireUploaded(ctx: Context, full: boolean): Promise<Journal> {
  const journal = readJournal(ctx.logDir, ctx.image.imageSha256);
  if (!journal.upload) throw new Error('no verified upload of this image in the journal: run upload first');
  const live = !!journal.init;
  for (const r of ctx.image.regions) {
    if (r.zeroInit && live) continue;
    const expected = r.zeroInit ? new Uint8Array(r.size) : r.bytes;
    const spans: Range[] = live ? r.immutable : [{ address: 0, size: r.size }];
    for (const span of spans) {
      const packets = Math.ceil(span.size / XT1.maxRead);
      const picks = full ? [...Array(packets).keys()] : [0, packets - 1, ...Array.from({ length: 14 }, (_, i) => Math.floor(((i + 1) * packets) / 15))];
      for (const p of new Set(picks)) {
        const off = span.address + p * XT1.maxRead;
        const n = Math.min(XT1.maxRead, span.address + span.size - off);
        if (n <= 0) continue;
        const got = await ctx.memory.read(r.address + off, n);
        if (!equalBytes(got, expected.subarray(off, off + n)))
          throw new Error(`${r.name} no longer holds the image at ${hex(r.address + off)} (battery pulled? run upload again)`);
      }
    }
  }
  ctx.log.trace('gate-upload', { full, live });
  return journal;
}

// ── ping ────────────────────────────────────────────────────────────────────

/** Run the stub with no operation: proves the stub path before anything real. */
export async function ping(ctx: Context): Promise<Record<string, unknown>> {
  return withDebug(ctx, async () => {
    allowScratch(ctx.memory, layoutOf(ctx));
    const run = await runStub(ctx.memory, layoutOf(ctx), [], ctx.log.trace);
    if (!run.ran || run.status !== 0) throw new Error(`ping failed: ${run.statusText}`);
    return { run: summarizeRun(run) };
  });
}

function summarizeRun(run: StubRun): Record<string, unknown> {
  return {
    ran: run.ran,
    status: run.statusText,
    opsDone: run.result.done,
    lastResult: hex(run.result.lastResult),
    failedOp: run.failedOp,
    found: run.status === 1 ? hex(run.result.found) : undefined,
    slotRestored: run.slotRestored,
    research: run.research,
  };
}

// ── init ────────────────────────────────────────────────────────────────────

export const EVENTS = ['settings', 'screenon', 'background'] as const;
export type InitEvent = (typeof EVENTS)[number];

export interface InitOptions {
  events: InitEvent[];
  fullVerify: boolean;
}

/** The stub operations for one boot event, as the upstream thunks deliver it. */
export function initOps(image: ModImage, event: InitEvent, withCache: boolean): StubOp[] {
  const p = image.init;
  const ops: StubOp[] = [];
  if (withCache)
    for (const r of image.regions)
      ops.push({ kind: Op.cache, a: r.address, b: r.size, c: 0, note: `clean+invalidate D, invalidate I over ${r.name}` });
  if (event === 'settings') {
    ops.push({ kind: Op.call, a: p.earlyCall, b: 0, c: 0, note: 'x70mod_init_early_call: clear spill BSS, FM_BootSettings' });
  } else if (event === 'screenon') {
    ops.push({ kind: Op.write, a: p.bootScreenOnDone, b: 1, c: 0, note: 'x70mod_boot_screen_on_done = 1' });
    ops.push({ kind: Op.write, a: p.initsLateState, b: 1, c: 0, note: 'x70mod_inits_late_state = 1' });
    ops.push({ kind: Op.call, a: p.runBootRange, b: p.screenOn.start, c: p.screenOn.stop, imm: p.screenOn.phase, note: 'FM_BootScreenOn' });
  } else {
    ops.push({ kind: Op.call, a: p.runBootRange, b: p.background.start, c: p.background.stop, imm: p.background.phase, note: 'FM_BootBackground' });
  }
  return ops;
}

export async function init(ctx: Context, opts: InitOptions): Promise<Record<string, unknown>> {
  return withDebug(ctx, async () => {
    const journal = await requireUploaded(ctx, opts.fullVerify);
    const done = new Set(journal.init?.events ?? []);
    const ordered = EVENTS.filter((e) => opts.events.includes(e));
    for (const e of ordered) {
      if (done.has(e)) throw new Error(`${e} inits already ran on this upload`);
      const before = EVENTS.slice(0, EVENTS.indexOf(e)).filter((x) => !done.has(x) && !ordered.includes(x));
      if (before.length) throw new Error(`${e} needs ${before.join(', ')} first (boot order)`);
    }
    allowScratch(ctx.memory, layoutOf(ctx));
    allowImage(ctx);
    const runs: Record<string, unknown>[] = [];
    let first = !journal.init;
    for (const event of ordered) {
      const ops = initOps(ctx.image, event, first);
      ctx.progress?.(`init ${event}: ${ops.length} op(s)`);
      const run = await runStub(ctx.memory, layoutOf(ctx), ops, ctx.log.trace);
      const counters = {
        stackPeak: await ctx.memory.read32(toUncached(ctx.image.init.stackPeak)),
        stackOverflows: await ctx.memory.read32(toUncached(ctx.image.init.stackOverflows)),
        stackRefused: await ctx.memory.read32(toUncached(ctx.image.init.stackRefused)),
      };
      runs.push({ event, ...summarizeRun(run), ...counters });
      if (!run.ran || run.status !== 0) throw new Error(`init ${event}: ${run.statusText}`);
      if (counters.stackOverflows) throw new Error(`init ${event}: init stack overflow, later inits were refused`);
      if (event === 'background') await ctx.memory.write32(toUncached(ctx.image.init.initsLateState), 2);
      first = false;
      done.add(event);
      journal.init = { at: new Date().toISOString(), events: [...done] };
      writeJournal(ctx.logDir, journal);
    }
    return { runs, events: [...done] };
  });
}

const journal0 = (ctx: Context): Journal => readJournal(ctx.logDir, ctx.image.imageSha256);

// ── hooks / unhook ──────────────────────────────────────────────────────────

export const PHASES = ['startup', 'main', 'overlays'] as const;

export interface HookOptions {
  phases: string[];
  dryRun: boolean;
  /** stub: check all then write all inside one stub run, IRQs masked (default).
   *  debug-write: host writes each word, then the stub syncs the caches. */
  mode: 'stub' | 'debug-write';
}

/** Check every word, then write every word, IRQs masked: nothing is written if one check fails. */
export function swapOps(states: HookState[], to: 'new' | 'old'): StubOp[] {
  const ops: StubOp[] = [{ kind: Op.irqOff, a: 0, b: 0, c: 0, note: 'mask IRQ' }];
  for (const s of states)
    ops.push({ kind: Op.check, a: s.hook.address, b: to === 'new' ? s.hook.old : s.hook.new, c: 0, note: s.hook.symbol });
  for (const s of states)
    ops.push({ kind: Op.write, a: s.hook.address, b: to === 'new' ? s.hook.new : s.hook.old, c: 0, note: s.hook.symbol });
  ops.push({ kind: Op.irqRestore, a: 0, b: 0, c: 0, note: 'restore IRQ mask' });
  return ops;
}

export async function hooks(ctx: Context, opts: HookOptions): Promise<Record<string, unknown>> {
  return withDebug(ctx, async () => {
    const journal = await requireUploaded(ctx, false);
    // Warm load: the stock firmware has already booted, so the hooked words go
    // live at once. Some point at tables the inits build (ui_setting_code_tables[5]
    // -> the qfn code table, filled by FM_BootBackground); with them still zero the
    // stock table walk runs off the end and the camera crashes (emulator rehearsal,
    // A1). Every init must run before any word is written.
    const missing = EVENTS.filter((e) => !(journal.init?.events ?? []).includes(e));
    if (missing.length && !opts.dryRun)
      throw new Error(`run init ${missing.join(',')} before hooks (a warm load crashes when words go live before the inits)`);
    const selected = ctx.image.hooks.filter((h) => opts.phases.includes(h.phase));
    const states = await readHookStates(ctx, selected);
    const counts = countStates(states);
    const others = states.filter((s) => s.state === 'other');
    const result: Record<string, unknown> = { phases: opts.phases, selected: selected.length, before: counts };
    if (others.length) {
      result.mismatches = others.map((s) => `${hex(s.hook.address)} ${s.hook.symbol}: ${hex(s.value)}, old ${hex(s.hook.old)}`);
      throw Object.assign(new Error(`${others.length} word(s) hold neither old nor new (first ${hex(others[0].hook.address)}): nothing written`), { result });
    }
    const todo = states.filter((s) => s.state === 'old');
    result.toWrite = todo.length;
    if (opts.dryRun) {
      result.dryRun = true;
      return result;
    }
    allowScratch(ctx.memory, layoutOf(ctx));
    const runs: Record<string, unknown>[] = [];
    if (opts.mode === 'stub') {
      for (const phase of PHASES) {
        const batch = todo.filter((s) => s.hook.phase === phase);
        if (!batch.length) continue;
        const run = await runStub(ctx.memory, layoutOf(ctx), swapOps(batch, 'new'), ctx.log.trace);
        runs.push({ phase, words: batch.length, ...summarizeRun(run) });
        if (!run.ran || run.status !== 0) throw Object.assign(new Error(`hooks ${phase}: ${run.statusText}`), { result: { ...result, runs } });
      }
    } else {
      const written: HookState[] = [];
      try {
        for (const s of todo) {
          ctx.memory.allow({ address: s.hook.address, size: 4, why: `hook ${s.hook.symbol}` });
          const now = await ctx.memory.read32(s.hook.address);
          if (now !== s.hook.old) throw new Error(`${hex(s.hook.address)} changed to ${hex(now)} before its write`);
          await ctx.memory.write32(s.hook.address, s.hook.new);
          written.push(s);
          const back = await ctx.memory.read32(s.hook.address);
          if (back !== s.hook.new) throw new Error(`${hex(s.hook.address)} reads ${hex(back)} after writing ${hex(s.hook.new)}`);
        }
      } catch (error) {
        const restored: string[] = [];
        for (const s of written.reverse()) {
          await ctx.memory.write32(s.hook.address, s.hook.old);
          restored.push(`${hex(s.hook.address)}=${hex(await ctx.memory.read32(s.hook.address))}`);
        }
        ctx.log.trace('hooks-rolled-back', { restored });
        throw error;
      } finally {
        // Debug writes are not I-cache coherent: sync every touched line in CPU context.
        if (written.length) {
          const ops: StubOp[] = written.map((s) => ({ kind: Op.cache, a: s.hook.address, b: 4, c: 0, note: s.hook.symbol }));
          const run = await runStub(ctx.memory, layoutOf(ctx), ops, ctx.log.trace);
          runs.push({ cacheSync: written.length, ...summarizeRun(run) });
        }
      }
    }
    const after = await readHookStates(ctx, selected);
    result.after = countStates(after);
    result.runs = runs;
    const wrong = after.filter((s) => s.state !== 'new');
    if (wrong.length) {
      ctx.progress?.(`${wrong.length} word(s) did not take: restoring`);
      await swapBack(ctx, after.filter((s) => s.state === 'new' && s.hook.old !== s.hook.new));
      throw Object.assign(new Error(`${wrong.length} word(s) do not hold new after install; rolled back`), { result });
    }
    const installed = new Set([...(journal.hooks?.installed ?? []), ...opts.phases]);
    journal.hooks = { at: new Date().toISOString(), installed: [...installed] };
    writeJournal(ctx.logDir, journal);
    return result;
  });
}

async function swapBack(ctx: Context, states: HookState[]): Promise<StubRun | null> {
  if (!states.length) return null;
  allowScratch(ctx.memory, layoutOf(ctx));
  const run = await runStub(ctx.memory, layoutOf(ctx), swapOps(states, 'old'), ctx.log.trace);
  if (!run.ran || run.status !== 0) throw new Error(`restore failed: ${run.statusText}${run.failedOp ? ` at ${run.failedOp}` : ''}`);
  return run;
}

export async function unhook(ctx: Context, opts: { phases: string[] }): Promise<Record<string, unknown>> {
  return withDebug(ctx, async () => {
    const selected = ctx.image.hooks.filter((h) => opts.phases.includes(h.phase));
    const states = await readHookStates(ctx, selected);
    const others = states.filter((s) => s.state === 'other');
    if (others.length) throw new Error(`${others.length} word(s) hold neither old nor new (first ${hex(others[0].hook.address)}): refusing to touch anything`);
    // Reverse phase order: overlays first, startup last.
    const live = states.filter((s) => s.state === 'new' && s.hook.old !== s.hook.new);
    const runs: Record<string, unknown>[] = [];
    for (const phase of [...PHASES].reverse()) {
      const batch = live.filter((s) => s.hook.phase === phase);
      const run = await swapBack(ctx, batch);
      if (run) runs.push({ phase, words: batch.length, ...summarizeRun(run) });
    }
    const after = countStates(await readHookStates(ctx, selected));
    const journal = journal0(ctx);
    if (journal.hooks) {
      journal.hooks.installed = journal.hooks.installed.filter((p) => !opts.phases.includes(p));
      writeJournal(ctx.logDir, journal);
    }
    return { restored: live.length, runs, after };
  });
}

// ── verify ──────────────────────────────────────────────────────────────────

export async function verify(ctx: Context, opts: { uncached: boolean }): Promise<Record<string, unknown>> {
  return withDebug(ctx, async () => {
    const out: Record<string, unknown>[] = [];
    const live = !!journal0(ctx).init;
    for (const r of ctx.image.regions) {
      if (r.zeroInit && live) {
        out.push({ name: r.name, skipped: 'spill BSS is live after init' });
        continue;
      }
      const address = opts.uncached ? toUncached(r.address) : r.address;
      const back = await ctx.memory.read(address, r.size, progressReporter(ctx, `verify ${r.name}`, r.size));
      const expected = r.zeroInit ? new Uint8Array(r.size) : r.bytes;
      const spans: Range[] = live ? r.immutable : [{ address: 0, size: r.size }];
      let first = -1;
      for (const span of spans) {
        const d = firstDifference(back.subarray(span.address, span.address + span.size), expected.subarray(span.address, span.address + span.size));
        if (d >= 0) {
          first = span.address + d;
          break;
        }
      }
      out.push({
        name: r.name,
        address: hex(address),
        compared: live ? '.text and .rodata (init has run)' : 'whole region',
        sha256: sha256(back),
        matches: first < 0,
        firstDifference: first < 0 ? null : hex(address + first),
      });
    }
    if (out.some((r) => r.matches === false)) throw Object.assign(new Error('image differs in DRAM'), { result: { regions: out } });
    return { regions: out };
  });
}

