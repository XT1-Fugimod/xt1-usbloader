// Per-stage JSON logs and the journal that gates the stages.
// Logs hold hex words and digests only; snapshots go to separate .bin files.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Journal {
  version: 1;
  imageSha256: string;
  /** Set by a successful upload; cleared by `journal --clear` after a battery pull. */
  upload?: { at: string; regions: { address: string; sha256: string }[] };
  init?: { at: string; events: string[] };
  hooks?: { at: string; installed: string[] };
}

export class StageLog {
  readonly stage: string;
  readonly startedAt = new Date();
  readonly events: { t: number; event: string; detail?: Record<string, unknown> }[] = [];
  result: Record<string, unknown> = {};
  ok = false;
  error?: string;

  constructor(stage: string) {
    this.stage = stage;
  }

  trace = (event: string, detail?: Record<string, unknown>): void => {
    this.events.push({ t: Date.now() - this.startedAt.getTime(), event, detail });
  };

  write(dir: string, extra: Record<string, unknown>): string {
    mkdirSync(dir, { recursive: true });
    const stamp = this.startedAt.toISOString().replaceAll(':', '-').replace(/\..*/, '');
    const path = join(dir, `${stamp}-${this.stage}.json`);
    writeFileSync(
      path,
      JSON.stringify({ stage: this.stage, startedAt: this.startedAt.toISOString(), ok: this.ok, error: this.error, ...extra, result: this.result, events: this.events }, null, 1),
    );
    return path;
  }
}

export function journalPath(dir: string): string {
  return join(dir, 'journal.json');
}

export function readJournal(dir: string, imageSha256: string): Journal {
  const path = journalPath(dir);
  if (existsSync(path)) {
    const j = JSON.parse(readFileSync(path, 'utf8')) as Journal;
    if (j.imageSha256 === imageSha256) return j;
  }
  return { version: 1, imageSha256 };
}

export function writeJournal(dir: string, journal: Journal): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(journalPath(dir), JSON.stringify(journal, null, 1));
}
