// The 'pr3463b' watch set: step 2 of our justjake/x70view#3463 review
// (our review of the PR, step 2), the PR's preconditions the 'pr3463'
// set does not read yet. Stock X-T1 5.52, REC, debug mode, read only:
// firmware words only, nothing comes from mods.elf, nothing is written.
// DRAM is read through the uncached alias (+0x40000000); the kernel roots in
// the 0xfff00xxx block are read 4 bytes at a time, like the tick word.
//
// Left out on purpose (address or size not pinned down in the review):
// - the code regions other than worker_apis (reader 0x8466d8, query
//   0x109fd94/0x10a1468/0x10a3780, cache 0x42624, barrier 0x43b34, worker
//   0x8a4b34, critical sections, messages, heap locks, allocator): no span is
//   given for them, so they are not hashed here;
// - the configuration view's bytes 0x80..0x9f through readConfigByte: the same
//   bytes are read here as DRAM (0x41edd880), which needs no config command.
import { dramPointer } from './watch-pr3463.ts';
import { hex, sha256, u32 } from './util.ts';
import { XT1 } from './xt1.ts';

/** xt1-552 facts, from our review of the PR (step 2). */
export const PR3463B_FIRMWARE = {
  /** service callback table 0x175cbbc (17 words); word 3 = vtable[3] 0x175cbc8. */
  callbackTable: 0x4175cbbc,
  callbackWords: 17,
  /** Stock words 0..3, then 13 zeros. */
  callbackStock: [0x010e92f8, 0x010e93a4, 0x010e9588, 0x010e95b4],
  /** query_dispatch 0x10a1468 passes 0x175e214 (r1) and +4 (r2) to slot[3]: no expected value. */
  outputFields: 0x4175e214,
  /** PR bootstrap scratch: configuration RAM 0x1edd800 + 0x80, 32 bytes, expected all zero. */
  bootstrap: 0x41edd880,
  bootstrapBytes: 32,
  /** kernel roots 0xc5e3e0 = (0x60880, 0xf0860). */
  kernelRoots: 0x40c5e3e0,
  kernelRootsStock: [0x00060880, 0x000f0860],
  /** heap lock 0xd79ee8, two words, (0, 0) when idle. */
  heapLock: 0x40d79ee8,
  /** channel ids 0xa7bce8 indexed by task-1: tasks 0x5a..0x5e = 2,2,2,1,1 (core+1). */
  channelIds: 0x40a7bce8,
  /** debug callbacks 0xb6d408, normal pair in REC with debug. */
  debugCallbacks: 0x40b6d408,
  debugCallbacksStock: [0x011ea0d4, 0x010a6318],
  /** heap break word 0xaf7448, inside the main heap. */
  heapBreak: 0x40af7448,
  heap: [0x00d7f120, 0x00eff120],
  /** preview observer 0xbed06c: +0x1dc geometry (0x02cf01df = 720x480), +0x1e0 source (<= 0x20000000). */
  observer: 0x40bed06c + 0x1dc,
  observerGeometry: 0x02cf01df,
  observerSourceMax: 0x20000000,
  /** Worker tasks (id, core), as x70_core_dump.worker_objects lists them. */
  workers: [
    [0x5a, 1],
    [0x5b, 1],
    [0x5c, 1],
    [0x5d, 0],
    [0x5e, 0],
  ] as readonly (readonly [number, number])[],
  /** Kernel0 roots of core k: 0xfff00320 + k*0x84 + 0x44 = task table, task count. */
  rootsBase: 0xfff00320,
  coreStride: 0x84,
  rootsOffset: 0x44,
  /** TCB: table + (id-1)*0x38; byte +0xc = 0x12 (waiting on its mailbox), word 2 = config, word 8 = core+1. */
  tcbBytes: 0x38,
  tcbState: 0x12,
  /** Task config 0x28: word 2 = worker entry 0x8a4b34, words 8..9 = (task, 1). */
  configBytes: 0x28,
  workerEntry: 0x008a4b34,
  /** worker_apis 0x8876d8, 0x5ec bytes: the only code span the review gives a size for. */
  workerApis: 0x408876d8,
  workerApisBytes: 0x5ec,
} as const;

const F = PR3463B_FIRMWARE;

export interface Pr3463bRange {
  name: string;
  address: number;
  size: number;
  source: string;
}

export interface Pr3463bPlan {
  ranges: Pr3463bRange[];
  fields: Map<string, number>;
  missing: string[];
}

export interface Pr3463bBytes {
  name: string;
  address: number;
  bytes: Uint8Array;
}

const firstWorker = F.workers[0][0];
const rootName = (core: number, word: number) => `task-roots-core${core}+${(F.rootsOffset + 4 * word).toString(16)}`;
const codeName = (i: number) => `code-worker-apis-${i}`;
const codeChunks = Math.ceil(F.workerApisBytes / XT1.maxRead);

export function pr3463bPlan(): Pr3463bPlan {
  const ranges: Pr3463bRange[] = [];
  const fw = (name: string, address: number, size: number) => ranges.push({ name, address, size, source: 'firmware' });
  fw('callback-table', F.callbackTable, 4 * F.callbackWords);
  fw('output-fields', F.outputFields, 8);
  fw('bootstrap', F.bootstrap, F.bootstrapBytes);
  fw('kernel-roots', F.kernelRoots, 8);
  fw('heap-lock', F.heapLock, 8);
  fw('channel-ids', F.channelIds + (firstWorker - 1) * 4, 4 * F.workers.length);
  fw('debug-callbacks', F.debugCallbacks, 8);
  fw('heap-break', F.heapBreak, 4);
  fw('observer', F.observer, 8);
  // 4-byte reads only in the 0xfff00xxx block.
  for (const core of [0, 1]) for (const w of [0, 1]) fw(rootName(core, w), F.rootsBase + core * F.coreStride + F.rootsOffset + 4 * w, 4);
  // Code, one range per packet so each read stays <= 248 bytes.
  for (let i = 0; i < codeChunks; i++) {
    const at = i * XT1.maxRead;
    fw(codeName(i), F.workerApis + at, Math.min(XT1.maxRead, F.workerApisBytes - at));
  }
  return { ranges, fields: new Map(), missing: [] };
}

function word(ranges: Pr3463bBytes[], name: string, offset = 0): number | null {
  const r = ranges.find((x) => x.name === name);
  return r && offset + 4 <= r.bytes.length ? u32(r.bytes, offset) : null;
}

/** Each worker's TCB, through its core's live task table (count checked, pointer kept in DRAM). */
export function pr3463bTaskFollowups(ranges: Pr3463bBytes[]): { name: string; address: number; size: number }[] {
  const out: { name: string; address: number; size: number }[] = [];
  for (const [task, core] of F.workers) {
    const table = word(ranges, rootName(core, 0));
    const count = word(ranges, rootName(core, 1));
    if (table === null || count === null || task > count || count > 128) continue;
    const tcb = dramPointer((table + (task - 1) * F.tcbBytes) >>> 0, F.tcbBytes);
    if (tcb !== null) out.push({ name: `tcb-${task.toString(16)}`, address: tcb, size: F.tcbBytes });
  }
  return out;
}

/** Each TCB's configuration (word 2), kept in DRAM. */
export function pr3463bConfigFollowups(ranges: Pr3463bBytes[]): { name: string; address: number; size: number }[] {
  const out: { name: string; address: number; size: number }[] = [];
  for (const [task] of F.workers) {
    const config = dramPointer(word(ranges, `tcb-${task.toString(16)}`, 8), F.configBytes);
    if (config !== null) out.push({ name: `task-config-${task.toString(16)}`, address: config, size: F.configBytes });
  }
  return out;
}

export interface TaskDecoded {
  task: string;
  core: number;
  tcb: string | null;
  state: number | null;
  core_word: number | null;
  entry: string | null;
  config_task: number | null;
  config_flag: number | null;
  /** state 0x12, word 8 = core+1, entry 0x8a4b34, config (task, 1): the PR's worker_objects checks. */
  ok: boolean | null;
}

export interface Pr3463bDecoded {
  callback_table: string[] | null;
  callback_stock: boolean | null;
  /** Word 3 is not the stock pointer: a hook is in place (must never be the case in stock REC). */
  slot3_hooked: boolean | null;
  output_fields: string[] | null;
  bootstrap_hex: string | null;
  bootstrap_zero: boolean | null;
  kernel_roots: string[] | null;
  kernel_roots_ok: boolean | null;
  heap_lock: number[] | null;
  heap_lock_idle: boolean | null;
  channel_ids: number[] | null;
  channel_ids_ok: boolean | null;
  debug_callbacks: string[] | null;
  debug_callbacks_ok: boolean | null;
  heap_break: string | null;
  heap_break_ok: boolean | null;
  observer_geometry: string | null;
  observer_source: string | null;
  observer_ok: boolean | null;
  tasks: TaskDecoded[];
  /** sha256 of worker_apis 0x8876d8 (0x5ec bytes), compared offline against the flat 5.52 image. */
  worker_apis_sha256: string | null;
}

const words = (ranges: Pr3463bBytes[], name: string, n: number): number[] | null => {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = word(ranges, name, 4 * i);
    if (v === null) return null;
    out.push(v);
  }
  return out;
};
const hexes = (v: number[] | null) => (v === null ? null : v.map(hex));
const eq = (a: number[] | null, b: readonly number[]) => (a === null ? null : a.length === b.length && a.every((x, i) => x === b[i]));

export function decodePr3463b(ranges: Pr3463bBytes[]): Pr3463bDecoded {
  const table = words(ranges, 'callback-table', F.callbackWords);
  const stockTable = [...F.callbackStock, ...new Array(F.callbackWords - F.callbackStock.length).fill(0)];
  const boot = ranges.find((r) => r.name === 'bootstrap');
  const roots = words(ranges, 'kernel-roots', 2);
  const lock = words(ranges, 'heap-lock', 2);
  const channels = words(ranges, 'channel-ids', F.workers.length);
  const debug = words(ranges, 'debug-callbacks', 2);
  const brk = word(ranges, 'heap-break');
  const observer = words(ranges, 'observer', 2);
  const tasks = F.workers.map(([task, core]): TaskDecoded => {
    const tcbRange = ranges.find((r) => r.name === `tcb-${task.toString(16)}`);
    const cfg = words(ranges, `task-config-${task.toString(16)}`, F.configBytes / 4);
    const state = tcbRange ? tcbRange.bytes[0xc] : null;
    const coreWord = word(ranges, `tcb-${task.toString(16)}`, 8 * 4);
    return {
      task: hex(task),
      core,
      tcb: tcbRange ? hex(tcbRange.address) : null,
      state,
      core_word: coreWord,
      entry: cfg ? hex(cfg[2]) : null,
      config_task: cfg ? cfg[8] : null,
      config_flag: cfg ? cfg[9] : null,
      ok: state === null || coreWord === null || cfg === null
        ? null
        : state === F.tcbState && coreWord === core + 1 && cfg[2] === F.workerEntry && cfg[8] === task && cfg[9] === 1,
    };
  });
  const code: Uint8Array[] = [];
  for (let i = 0; i < codeChunks; i++) {
    const r = ranges.find((x) => x.name === codeName(i));
    if (r) code.push(r.bytes);
  }
  return {
    callback_table: hexes(table),
    callback_stock: eq(table, stockTable),
    slot3_hooked: table === null ? null : table[3] !== XT1.stockFn,
    output_fields: hexes(words(ranges, 'output-fields', 2)),
    bootstrap_hex: boot ? Buffer.from(boot.bytes).toString('hex') : null,
    bootstrap_zero: boot ? boot.bytes.every((b) => b === 0) : null,
    kernel_roots: hexes(roots),
    kernel_roots_ok: eq(roots, F.kernelRootsStock),
    heap_lock: lock,
    heap_lock_idle: eq(lock, [0, 0]),
    channel_ids: channels,
    channel_ids_ok: eq(channels, F.workers.map(([, core]) => core + 1)),
    debug_callbacks: hexes(debug),
    debug_callbacks_ok: eq(debug, F.debugCallbacksStock),
    heap_break: brk === null ? null : hex(brk),
    heap_break_ok: brk === null ? null : brk >= F.heap[0] && brk <= F.heap[1],
    observer_geometry: observer ? hex(observer[0]) : null,
    observer_source: observer ? hex(observer[1]) : null,
    observer_ok: observer ? observer[0] === F.observerGeometry && observer[1] <= F.observerSourceMax : null,
    tasks,
    worker_apis_sha256: code.length === codeChunks ? sha256(...code) : null,
  };
}

const flag = (v: boolean | null, ok: string, bad: string) => (v === null ? `${ok}?` : v ? ok : bad);

/** One line: every check as ok / FAIL, then the worker tasks. */
export function pr3463bLine(d: Pr3463bDecoded): string {
  const tasks = d.tasks
    .map((t) => `${t.task.replace(/^0x0+/, '')}:${t.state === null ? '?' : `s${t.state.toString(16)}`}${t.ok === false ? '!' : ''}`)
    .join(',');
  return [
    `cb ${flag(d.callback_stock, 'stock', 'DIFF')}${d.slot3_hooked ? ' SLOT3-HOOKED' : ''}`,
    `out ${d.output_fields ? d.output_fields.join(',') : '?'}`,
    `boot ${flag(d.bootstrap_zero, 'zero', 'NONZERO')}`,
    `roots ${flag(d.kernel_roots_ok, 'ok', 'DIFF')}`,
    `lock ${flag(d.heap_lock_idle, 'idle', 'HELD')}`,
    `chan ${d.channel_ids ? d.channel_ids.join(',') : '?'}${d.channel_ids_ok === false ? ' DIFF' : ''}`,
    `dbg ${flag(d.debug_callbacks_ok, 'ok', 'DIFF')}`,
    `brk ${d.heap_break ?? '?'}${d.heap_break_ok === false ? ' OUT' : ''}`,
    `obs ${flag(d.observer_ok, 'ok', 'DIFF')}`,
    `tasks ${tasks}${d.tasks.every((t) => t.ok) ? ' ok' : ''}`,
    `apis ${d.worker_apis_sha256 ? d.worker_apis_sha256.slice(0, 12) : '?'}`,
  ].join(' | ');
}
