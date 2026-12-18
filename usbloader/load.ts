// The warm load as one sequence on one camera connection: upload, ping,
// init (all events), hooks (all phases), the only safe order. Shared by the
// CLI `load` stage and by tools that need the same op stream (transcripts).
import type { ModImage } from './image.ts';
import { StageLog } from './journal.ts';
import { Memory, type CameraSession } from './session.ts';
import { EVENTS, hooks, init, PHASES, ping, upload, type Context } from './stages.ts';

export const LOAD_SEQUENCE: readonly [string, (ctx: Context) => Promise<Record<string, unknown>>][] = [
  ['upload', (ctx) => upload(ctx, { skipSpill: false })],
  ['ping', (ctx) => ping(ctx)],
  ['init', (ctx) => init(ctx, { events: [...EVENTS], fullVerify: false })],
  ['hooks', (ctx) => hooks(ctx, { phases: [...PHASES], dryRun: false, mode: 'stub' })],
];

export interface LoadOptions {
  image: ModImage;
  session: CameraSession;
  logDir: string;
  say: (line: string) => void;
  /** Called before each stage starts (transcript stage markers). */
  onStage?: (name: string) => void;
  /** Extra fields written into every stage log. */
  common?: Record<string, unknown>;
}

/** Runs the sequence, stops at the first failed stage. Returns true on success. */
export async function runLoad(opts: LoadOptions): Promise<boolean> {
  const { image, session, logDir, say } = opts;
  for (const [name, step] of LOAD_SEQUENCE) {
    const slog = new StageLog(name);
    const memory = new Memory(session);
    opts.onStage?.(name);
    say(`=== ${name}`);
    let failed = false;
    try {
      slog.result = await step({ image, memory, log: slog, logDir, progress: say });
      slog.ok = true;
    } catch (error) {
      failed = true;
      slog.error = error instanceof Error ? error.message : String(error);
      const extra = (error as { result?: Record<string, unknown> }).result;
      if (extra) slog.result = extra;
    }
    slog.result.io = { packetsRead: memory.packetsRead, packetsWritten: memory.packetsWritten };
    const path = slog.write(logDir, opts.common ?? {});
    say(`${slog.ok ? 'OK' : 'FAILED'} ${name}: log ${path}${slog.error ? ` (${slog.error})` : ''}`);
    if (failed) return false;
  }
  return true;
}
