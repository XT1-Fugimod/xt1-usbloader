// Opt-in transcript of every camera primitive a run performs, for the pocket
// loader (ESP32) to replay against: op, address, length, data, reply, in order.
// Enabled by --transcript <file> or USBLOADER_TRANSCRIPT=<file>; off by default.
//
// Byte payloads of at most INLINE_MAX bytes are stored as hex; longer ones as
// their SHA-256 only (no binary over 128 bytes in JSON, CLAUDE.md). A replayer
// rebuilds long read replies from what it wrote and checks them by hash.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CameraSession } from './session.ts';
import { sha256 } from './util.ts';

export const TRANSCRIPT_VERSION = 1;
export const INLINE_MAX = 128;

export interface Payload {
  length: number;
  /** Present when length <= INLINE_MAX. */
  hex?: string;
  /** Present when length > INLINE_MAX. */
  sha256?: string;
}

export type TranscriptOp =
  | { i: number; stage: string; op: 'read'; address: number; length: number; reply?: Payload; error?: string; ms: number }
  | { i: number; stage: string; op: 'write'; address: number; length: number; data: Payload; error?: string; ms: number }
  | { i: number; stage: string; op: 'research'; tag: number; reply?: { ok: boolean; detail: string }; error?: string; ms: number }
  | { i: number; stage: string; op: 'readConfig'; offset: number; value?: number; error?: string; ms: number }
  | { i: number; stage: string; op: 'writeConfig'; offset: number; value: number; error?: string; ms: number }
  | { i: number; stage: string; op: 'close'; error?: string; ms: number };

export interface Transcript {
  version: number;
  tool: 'usbloader';
  startedAt: string;
  transport: string;
  imageSha256: string;
  /** Hardware constants of the run, so a replayer can check its own. */
  limits: { maxRead: number; maxWrite: number; inlineMax: number };
  ops: TranscriptOp[];
}

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');

export function payload(bytes: Uint8Array): Payload {
  return bytes.length <= INLINE_MAX ? { length: bytes.length, hex: toHex(bytes) } : { length: bytes.length, sha256: sha256(bytes) };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Wraps a session and records what passes through it; behaviour is unchanged. */
export class TranscriptRecorder implements CameraSession {
  readonly kind: string;
  readonly inner: CameraSession;
  /** Set by the caller before each stage; stored with every op. */
  stage = '';
  private readonly started = Date.now();
  private readonly transcript: Transcript;

  constructor(inner: CameraSession, meta: { transport: string; imageSha256: string; maxRead: number; maxWrite: number }) {
    this.inner = inner;
    this.kind = inner.kind;
    this.transcript = {
      version: TRANSCRIPT_VERSION,
      tool: 'usbloader',
      startedAt: new Date(this.started).toISOString(),
      transport: meta.transport,
      imageSha256: meta.imageSha256,
      limits: { maxRead: meta.maxRead, maxWrite: meta.maxWrite, inlineMax: INLINE_MAX },
      ops: [],
    };
  }

  get ops(): readonly TranscriptOp[] {
    return this.transcript.ops;
  }

  private push<T extends TranscriptOp>(op: Omit<T, 'i' | 'stage' | 'ms'>): T {
    const full = { i: this.transcript.ops.length, stage: this.stage, ms: Date.now() - this.started, ...op } as T;
    this.transcript.ops.push(full);
    return full;
  }

  async readPacket(address: number, length: number): Promise<Uint8Array> {
    const rec = this.push<Extract<TranscriptOp, { op: 'read' }>>({ op: 'read', address, length });
    try {
      const bytes = await this.inner.readPacket(address, length);
      rec.reply = payload(bytes);
      return bytes;
    } catch (error) {
      rec.error = message(error);
      throw error;
    }
  }

  async writePacket(address: number, data: Uint8Array): Promise<void> {
    const rec = this.push<Extract<TranscriptOp, { op: 'write' }>>({ op: 'write', address, length: data.length, data: payload(data) });
    try {
      await this.inner.writePacket(address, data);
    } catch (error) {
      rec.error = message(error);
      throw error;
    }
  }

  async research(tag: number): Promise<{ ok: boolean; detail: string }> {
    const rec = this.push<Extract<TranscriptOp, { op: 'research' }>>({ op: 'research', tag });
    try {
      const reply = await this.inner.research(tag);
      rec.reply = { ok: reply.ok, detail: reply.detail };
      return reply;
    } catch (error) {
      rec.error = message(error);
      throw error;
    }
  }

  async readConfigByte(offset: number): Promise<number> {
    const rec = this.push<Extract<TranscriptOp, { op: 'readConfig' }>>({ op: 'readConfig', offset });
    try {
      const value = await this.inner.readConfigByte(offset);
      rec.value = value;
      return value;
    } catch (error) {
      rec.error = message(error);
      throw error;
    }
  }

  async writeConfigByte(offset: number, value: number): Promise<void> {
    const rec = this.push<Extract<TranscriptOp, { op: 'writeConfig' }>>({ op: 'writeConfig', offset, value });
    try {
      await this.inner.writeConfigByte(offset, value);
    } catch (error) {
      rec.error = message(error);
      throw error;
    }
  }

  async close(): Promise<void> {
    const rec = this.push<Extract<TranscriptOp, { op: 'close' }>>({ op: 'close' });
    try {
      await this.inner.close();
    } catch (error) {
      rec.error = message(error);
      throw error;
    }
  }

  toJSON(): Transcript {
    return this.transcript;
  }

  write(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(this.transcript, null, 0).replaceAll('},{', '},\n{'));
  }
}
