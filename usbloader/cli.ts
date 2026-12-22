// usbloader: load an x70view mod image into X-T1 DRAM over USB, RAM only.
// Nothing is ever written to NAND or flash; a battery pull returns to stock.
//
//   node usbloader/cli.ts <stage> --image <dir> [--transport sim|camera] [options]
//
// Stages, one per invocation, in this order (README.md, steps 1-3):
//   inspect   offline: regions, hashes, hooks checked against stock units and RAM dumps
//   probe     read-only: read the target DRAM (248-byte packets), snapshot, compare
//             [--stride N] [--previous <snapshot dir>] [--hooks] [--candidates]
//   upload    write the regions, read everything back, compare hashes. No execution
//             [--skip-spill]
//   ping      run the stub with no operation (proves the stub path)
//   init      run the image's boot inits through the stub; no hook installed
//             [--events settings,screenon,background] [--full-verify]
//   hooks     check each word == old, write new, read back, cache sync; refused until
//             all three init events ran (warm load: live words before inits crash)
//             [--phases startup,main,overlays] [--dry-run] [--mode stub|debug-write]
//   unhook    restore every installed word to old [--phases ...]
//   verify    full readback of the regions [--uncached]
//   journal   show the stage journal [--clear after a battery pull]
//   watch     read-only monitor: samples core-1 jobs, still passes, effect arena
//             (and with --set full the graphics heap) to <log-dir>/watch-<date>.jsonl
//             [--interval ms (500)] [--duration s (60, 0 = until Ctrl-C)] [--set short|full|matte|focus|controls|pr3463|pr3463b|shutter|raf3607|stack]
//             --set pr3463, pr3463b, shutter and raf3607 read stock firmware words only and run without --image
//   sim-pull  simulated battery pull (sim transport only)
//
// SD card bridge (justjake/x70view#4129), optional, --image not needed:
//   bridge-facts  read-only: upstream card_bridge_live_check reads, same order and
//                 allowlist (start routine, bridge program, SATA lock, configuration
//                 pointer, link values, IDENTIFY words without the serial, 5 registers,
//                 kernel tick over N s). Stops on a SHA, no card, timer or tick mismatch
//                 [--tick-seconds N (60)]
//   bridge-test   RAM only, refused without --yes-bridge-test. Places the bridge test
//                 image at 0x01d40000 (proven 'main' RAM, must be empty), then through
//                 the stub (vtable[3] + Research(0x10), restored in finally): NONE,
//                 10 x TIMER (4 ms), BRIDGE; stops at the first failure. Then the kernel
//                 tick over 1 s and, with --stock-state, stock's start routine(1).
//                 Afterwards: power the camera off and on (the bridge is not stock).
//                 [--bridge-image <image.bin> (package.json beside it; default
//                 usbloader/bridge-ram-test/image.bin)] [--stock-state]
//                 [--usb-timeout ms (20000 minimum for this stage)]
//   bridge-write  RAM only, refused without --yes-bridge-test (x70view#4140's write
//                 driver). Same placement and pre-checks as bridge-test, then NONE and
//                 READ (bridge start, MBR, the last sector before the first partition,
//                 which no file system uses). With --yes-sd-write it then writes a
//                 pattern there, reads it back, writes the original back, reads it
//                 back, and READs again; without it nothing is written to the card.
//                 Afterwards: power the camera off and on.
//                 [--write-image <image.bin> (default usbloader/bridge-write-test/image.bin)]
//                 [--stock-state] [--usb-timeout ms (20000 minimum)]
//   SD card: FM_EXR2.BIN in the root (CRC-32 461ad6d5) or no file: both are results.
//
// --usb-timeout <ms> sets the USB transfer timeout of the camera page (default 5000;
// bridge-test defaults to and requires at least 20000).
//
// --transcript <file> (or USBLOADER_TRANSCRIPT) records every camera primitive
// of the run (op, address, length, data or its SHA-256, reply) to a JSON file,
// written at the end even when the run fails. Off by default.
//
// --transport camera serves http://127.0.0.1:<port>/relay.mjs; paste the printed
// import line in the console of the FujiMod dev page (the URL `pnpm run dev` prints).
//
// Local files (never committed): logs and snapshots go to --log-dir, else
// $USBLOADER_LOG_DIR, else <private>/logs; stock RAM dumps for inspect come from
// --dump, else every .bin in $USBLOADER_STOCK_BACKUP, else <private>/stock-backup.
// <private> is $USBLOADER_PRIVATE_DIR, else xt1-private/ at the repository root (git-ignored).
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadImage, type ModImage } from './image.ts';
import { inspect } from './inspect.ts';
import { journalPath, readJournal, StageLog } from './journal.ts';
import { DEFAULT_TRANSFER_TIMEOUT_MS, RelaySession } from './relay.ts';
import { BRIDGE, bridgeFacts, bridgeTest, DEFAULT_BRIDGE_IMAGE, HaltingSession, loadBridgeImage } from './bridge.ts';
import { bridgeWrite, DEFAULT_WRITE_IMAGE, loadWriteImage } from './bridge-write.ts';
import { Memory, type CameraSession } from './session.ts';
import { bridgeRamTestModel, bridgeWriteModel, cardWithMbr, imageCallModel, SimCamera } from './sim.ts';
import { EVENTS, hooks, init, PHASES, ping, probe, unhook, upload, verify, type Context, type InitEvent } from './stages.ts';
import { runLoad } from './load.ts';
import { TranscriptRecorder } from './transcript.ts';
import { XT1 } from './xt1.ts';
import { loadDump, loadStockUnits, type StockReference } from './stock.ts';
import { watch, WATCH_SETS, type WatchSet } from './watch.ts';

/** <repository>/xt1-private: git-ignored home of logs, snapshots and stock dumps. */
const PRIVATE_DIR = resolve(process.env.USBLOADER_PRIVATE_DIR || fileURLToPath(new URL('../xt1-private', import.meta.url)));
const DEFAULT_DUMPS = resolve(process.env.USBLOADER_STOCK_BACKUP || join(PRIVATE_DIR, 'stock-backup'));
const DEFAULT_LOGS = resolve(process.env.USBLOADER_LOG_DIR || join(PRIVATE_DIR, 'logs'));

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    image: { type: 'string', default: process.env.USBLOADER_IMAGE },
    'stock-units': { type: 'string', default: process.env.USBLOADER_STOCK_UNITS },
    dump: { type: 'string', multiple: true },
    'log-dir': { type: 'string' },
    transport: { type: 'string' },
    port: { type: 'string', default: '8765' },
    'sim-state': { type: 'string', default: join(tmpdir(), 'usbloader-sim') },
    stride: { type: 'string', default: '1' },
    previous: { type: 'string' },
    hooks: { type: 'boolean', default: false },
    candidates: { type: 'boolean', default: false },
    'skip-spill': { type: 'boolean', default: false },
    events: { type: 'string', default: EVENTS.join(',') },
    'full-verify': { type: 'boolean', default: false },
    phases: { type: 'string', default: PHASES.join(',') },
    'dry-run': { type: 'boolean', default: false },
    mode: { type: 'string', default: 'stub' },
    uncached: { type: 'boolean', default: false },
    clear: { type: 'boolean', default: false },
    quiet: { type: 'boolean', default: false },
    interval: { type: 'string', default: '500' },
    duration: { type: 'string', default: '60' },
    set: { type: 'string', default: 'short' },
    transcript: { type: 'string', default: process.env.USBLOADER_TRANSCRIPT },
    'bridge-image': { type: 'string', default: DEFAULT_BRIDGE_IMAGE },
    'tick-seconds': { type: 'string', default: '60' },
    'yes-bridge-test': { type: 'boolean', default: false },
    'write-image': { type: 'string', default: DEFAULT_WRITE_IMAGE },
    'yes-sd-write': { type: 'boolean', default: false },
    'stock-state': { type: 'boolean', default: false },
    'usb-timeout': { type: 'string' },
  },
});

const stage = positionals[0];
const interrupt = new AbortController();
const say = (line: string) => {
  if (!values.quiet) process.stderr.write(line + '\n');
};

function stockReference(): StockReference {
  const notes: string[] = [];
  const units = values['stock-units'] ? loadStockUnits(values['stock-units']) : [];
  if (!units.length) notes.push('no --stock-units: hook old values are checked against RAM dumps only');
  const dumpSpecs = values.dump ?? (existsSync(DEFAULT_DUMPS) ? readdirSync(DEFAULT_DUMPS).filter((f) => f.endsWith('.bin')).map((f) => join(DEFAULT_DUMPS, f)) : []);
  const dumps = dumpSpecs.map(loadDump);
  return { units, dumps, notes };
}

/** Stand-in for watch --set pr3463 without --image: no regions, no hooks, no symbols. */
function firmwareOnlyImage(): ModImage {
  const r = { start: 0, stop: 0, records: 0, phase: 0 };
  return {
    dir: '(none: firmware-only watch set)',
    target: 'xt1-552',
    firmwareSha256: '',
    builtUtc: '',
    mods: [],
    regions: [],
    hooks: [],
    sections: [],
    init: { earlyCall: 0, runBootRange: 0, settings: r, screenOn: r, background: r, bootScreenOnDone: 0, initsLateState: 0, stackPeak: 0, stackOverflows: 0, stackRefused: 0 },
    symbols: new Map(),
    imageSha256: 'none',
    warnings: [],
  };
}

function list<T extends string>(text: string, allowed: readonly T[], what: string): T[] {
  const items = text.split(',').map((s) => s.trim()).filter(Boolean);
  for (const i of items) if (!allowed.includes(i as T)) throw new Error(`unknown ${what} ${i} (allowed: ${allowed.join(', ')})`);
  return items as T[];
}

let recorder: TranscriptRecorder | undefined;

/** The camera transport, wrapped by the transcript recorder when one is asked for. */
async function openTransport(image: ModImage | null, imageSha256 = image?.imageSha256 ?? ''): Promise<{ session: CameraSession; done: (failed: boolean) => Promise<void> }> {
  const opened = await openRawTransport(image);
  const path = values.transcript;
  if (!path) return opened;
  recorder = new TranscriptRecorder(opened.session, { transport: String(values.transport), imageSha256, maxRead: XT1.maxRead, maxWrite: XT1.maxWrite });
  recorder.stage = stage;
  const rec = recorder;
  return {
    session: rec,
    done: async (failed) => {
      try {
        await opened.done(failed);
      } finally {
        rec.write(resolve(path));
        say(`transcript: ${rec.ops.length} op(s) in ${resolve(path)}`);
      }
    },
  };
}

async function openRawTransport(image: ModImage | null): Promise<{ session: CameraSession; done: (failed: boolean) => Promise<void> }> {
  if (values.transport === 'sim' && !image) {
    // Bridge stages: stock units if given, and a plausible bridge test result.
    const units = values['stock-units'] ? loadStockUnits(values['stock-units']) : [];
    const sim = new SimCamera(units, stage === 'bridge-write'
      ? bridgeWriteModel({ entry: BRIDGE.base + 32, card: cardWithMbr(8192, 0x01dacc00) })
      : bridgeRamTestModel({ entry: BRIDGE.base + 32 }));
    const dir = values['sim-state'] as string;
    if (sim.load(dir)) say(`simulated camera: state from ${dir}`);
    return { session: sim, done: async () => sim.save(dir) };
  }
  if (values.transport === 'sim' && image) {
    const units = values['stock-units'] ? loadStockUnits(values['stock-units']) : [];
    const s = image.symbols;
    const spill = [
      ['__x70mod_spill_bss_start', '__x70mod_spill_bss_end'],
      ['__x70mod_spill_shared_start', '__x70mod_spill_shared_end'],
    ]
      .filter(([a, b]) => s.has(a) && s.has(b))
      .map(([a, b]) => ({ start: s.get(a) as number, end: s.get(b) as number }));
    const sim = new SimCamera(units, imageCallModel(image.init, spill));
    const dir = values['sim-state'] as string;
    if (sim.load(dir)) say(`simulated camera: state from ${dir}`);
    else say(`simulated camera: fresh stock state (${dir})`);
    return { session: sim, done: async () => sim.save(dir) };
  }
  if (values.transport === 'camera') {
    const relay = new RelaySession(Number(values.port), { transferTimeoutMs: usbTimeoutMs() });
    await relay.listen();
    say('Camera transport. In the FujiMod dev page console (F5 first), with no other tool session open, paste:');
    say(`  ${relay.snippet()}`);
    const info = await relay.hello;
    say(`camera page connected: ${JSON.stringify(info)}`);
    return { session: relay, done: async () => relay.close() };
  }
  throw new Error('camera stages need --transport sim or --transport camera');
}

const BRIDGE_TEST_MIN_TIMEOUT_MS = 20_000;

function usbTimeoutMs(): number {
  const bridge = stage === 'bridge-test' || stage === 'bridge-write';
  const ms = values['usb-timeout'] !== undefined ? Number(values['usb-timeout']) : bridge ? BRIDGE_TEST_MIN_TIMEOUT_MS : DEFAULT_TRANSFER_TIMEOUT_MS;
  if (!(ms > 0)) throw new Error('--usb-timeout is a positive number of milliseconds');
  if (bridge && ms < BRIDGE_TEST_MIN_TIMEOUT_MS) throw new Error(`${stage} needs --usb-timeout >= ${BRIDGE_TEST_MIN_TIMEOUT_MS} (a bridge call may run 8 s and more)`);
  return ms;
}

/** bridge-facts / bridge-test: their own context, --image optional. */
async function runBridgeStage(): Promise<number> {
  if ((stage === 'bridge-test' || stage === 'bridge-write') && !values['yes-bridge-test'])
    throw new Error(`${stage} restarts the SD card bridge from RAM: refused without --yes-bridge-test`);
  usbTimeoutMs();
  const tickSeconds = Number(values['tick-seconds']);
  if (!(tickSeconds > 0)) throw new Error('--tick-seconds is a positive number');
  const bridgeImage = stage === 'bridge-test' ? loadBridgeImage(resolve(values['bridge-image'] as string))
    : stage === 'bridge-write' ? loadWriteImage(resolve(values['write-image'] as string)) : null;
  const modImage = values.image ? loadImage(values.image) : undefined;
  const logDir = values['log-dir'] ?? (values.transport === 'sim' ? join(values['sim-state'] as string, 'logs') : DEFAULT_LOGS);
  const log = new StageLog(stage);
  const common = { bridgeImage: bridgeImage?.path, bridgeImageSha256: bridgeImage?.sha256, transport: values.transport ?? 'offline' };
  const { session, done } = await openTransport(null, bridgeImage?.sha256 ?? 'bridge-facts');
  const memory = new Memory(new HaltingSession(session));
  let failed = false;
  try {
    const ctx = { memory, log, logDir, progress: say, modImage };
    log.result = stage === 'bridge-facts'
      ? await bridgeFacts(ctx, { tickSeconds })
      : stage === 'bridge-write'
      ? await bridgeWrite(ctx, { yes: values['yes-bridge-test'] as boolean, write: values['yes-sd-write'] as boolean, image: bridgeImage as NonNullable<typeof bridgeImage>, stockState: values['stock-state'] as boolean })
      : await bridgeTest(ctx, { yes: values['yes-bridge-test'] as boolean, image: bridgeImage as NonNullable<typeof bridgeImage>, stockState: values['stock-state'] as boolean });
    log.ok = true;
  } catch (error) {
    failed = true;
    log.error = error instanceof Error ? error.message : String(error);
    const extra = (error as { result?: Record<string, unknown> }).result;
    if (extra) log.result = extra;
  } finally {
    log.result.io = { packetsRead: memory.packetsRead, packetsWritten: memory.packetsWritten, bytesRead: memory.bytesRead, bytesWritten: memory.bytesWritten };
    const path = log.write(logDir, common);
    await done(failed);
    console.log(JSON.stringify({ stage, ok: log.ok, error: log.error, ...log.result }, null, 1));
    say(`${log.ok ? 'OK' : 'FAILED'}: log ${path}`);
  }
  return failed ? 1 : 0;
}

async function main(): Promise<number> {
  if (!stage || stage === 'help') {
    say('usage: node usbloader/cli.ts <inspect|probe|upload|ping|init|hooks|unhook|verify|load|watch|journal|sim-pull|bridge-facts|bridge-test|bridge-write> --image <dir> [--transport sim|camera]');
    return stage ? 0 : 2;
  }
  if (stage === 'sim-pull') {
    const dir = values['sim-state'] as string;
    rmSync(dir, { recursive: true, force: true });
    say(`simulated battery pull: ${dir} cleared (DRAM back to stock)`);
    return 0;
  }
  if (stage === 'bridge-facts' || stage === 'bridge-test' || stage === 'bridge-write') return runBridgeStage();
  // The pr3463 watch set reads stock firmware words only: it needs no image.
  const firmwareOnly = stage === 'watch' && ['pr3463', 'pr3463b', 'shutter', 'raf3607'].includes(values.set as string) && !values.image;
  if (!values.image && !firmwareOnly) throw new Error('--image <x70view image dir> is required (or USBLOADER_IMAGE)');
  const image = firmwareOnly ? firmwareOnlyImage() : loadImage(values.image as string);
  const logDir = values['log-dir'] ?? (values.transport === 'sim' ? join(values['sim-state'] as string, 'logs') : DEFAULT_LOGS);
  const log = new StageLog(stage);
  const common = { image: image.dir, imageSha256: image.imageSha256, transport: values.transport ?? 'offline' };

  if (stage === 'journal') {
    if (values.clear) rmSync(journalPath(logDir), { force: true });
    console.log(JSON.stringify(readJournal(logDir, image.imageSha256), null, 1));
    return 0;
  }
  if (stage === 'inspect') {
    const { ok, report } = inspect(image, stockReference());
    log.ok = ok;
    log.result = report;
    if (!ok) log.error = 'hook verification failed';
    const path = log.write(logDir, common);
    console.log(JSON.stringify(report, null, 1));
    say(`${ok ? 'OK' : 'FAILED'}: log ${path}`);
    return ok ? 0 : 1;
  }

  const stages: Record<string, (ctx: Context) => Promise<Record<string, unknown>>> = {
    probe: (ctx) => probe(ctx, { stride: Math.max(1, Number(values.stride)), previous: values.previous, hooks: values.hooks as boolean, candidates: values.candidates as boolean }),
    upload: (ctx) => upload(ctx, { skipSpill: values['skip-spill'] as boolean }),
    ping: (ctx) => ping(ctx),
    init: (ctx) => init(ctx, { events: list<InitEvent>(values.events as string, EVENTS, 'event'), fullVerify: values['full-verify'] as boolean }),
    hooks: (ctx) => {
      const mode = values.mode === 'debug-write' ? 'debug-write' : values.mode === 'stub' ? 'stub' : null;
      if (!mode) throw new Error('--mode is stub or debug-write');
      return hooks(ctx, { phases: list(values.phases as string, PHASES, 'phase'), dryRun: values['dry-run'] as boolean, mode });
    },
    unhook: (ctx) => unhook(ctx, { phases: list(values.phases as string, PHASES, 'phase') }),
    verify: (ctx) => verify(ctx, { uncached: values.uncached as boolean }),
    watch: (ctx) => {
      const set = values.set as WatchSet;
      if (!WATCH_SETS.includes(set)) throw new Error(`--set is ${WATCH_SETS.join(' or ')}`);
      const intervalMs = Number(values.interval);
      const durationMs = Number(values.duration) * 1000;
      if (!(intervalMs >= 0) || !(durationMs >= 0)) throw new Error('--interval and --duration are non-negative numbers');
      return watch(ctx, { set, intervalMs, durationMs, signal: interrupt.signal, onLine: (line) => process.stdout.write(line + '\n') });
    },
  };
  if (stage === 'load') {
    // One camera connection for the whole warm load, in the only safe order:
    // upload, ping, init (all events), hooks (all phases). Starts from a clean
    // journal (the camera must come from a battery pull). Stops at the first error.
    rmSync(journalPath(logDir), { force: true });
    const { session, done } = await openTransport(image);
    let failed = true;
    try {
      failed = !(await runLoad({ image, session, logDir, say, common, onStage: (name) => recorder && (recorder.stage = name) }));
    } finally {
      await done(failed);
    }
    say(failed ? 'LOAD FAILED: see the log above' : 'LOAD DONE: the mods are installed. Unplug USB and use the camera.');
    return failed ? 1 : 0;
  }
  const run = stages[stage];
  if (!run) throw new Error(`unknown stage ${stage}`);
  if (stage === 'watch') {
    // Ctrl-C ends the sampling after the read in flight; the finally below
    // then restores the debug flag and closes the relay. A second Ctrl-C quits.
    process.on('SIGINT', () => {
      if (interrupt.signal.aborted) process.exit(130);
      say('Ctrl-C: stopping after the current sample, closing the camera session...');
      interrupt.abort();
    });
  }
  const { session, done } = await openTransport(image);
  const memory = new Memory(session);
  let failed = false;
  try {
    log.result = await run({ image, memory, log, logDir, progress: say });
    log.ok = true;
  } catch (error) {
    failed = true;
    log.error = error instanceof Error ? error.message : String(error);
    const extra = (error as { result?: Record<string, unknown> }).result;
    if (extra) log.result = extra;
  } finally {
    log.result.io = { packetsRead: memory.packetsRead, packetsWritten: memory.packetsWritten, bytesRead: memory.bytesRead, bytesWritten: memory.bytesWritten };
    log.result.allowedWrites = memory.allowedRanges().map((r) => `${r.why}`);
    const path = log.write(logDir, common);
    await done(failed);
    console.log(JSON.stringify({ stage, ok: log.ok, error: log.error, ...log.result }, null, 1));
    say(`${log.ok ? 'OK' : 'FAILED'}: log ${path}`);
  }
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`usbloader: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  },
);
