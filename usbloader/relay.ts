// Camera transport: the FujiMod dev page (WebUSB) runs browser-relay.ts and
// executes the four ff80 primitives this process asks for over loopback HTTP.
// All loader logic stays here; the page only relays packets.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { CameraSession } from './session.ts';
import { XT1 } from './xt1.ts';

interface Pending {
  id: number;
  op: Record<string, unknown>;
  payload?: Uint8Array;
  resolve: (value: { bytes?: Uint8Array; json?: Record<string, unknown> }) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const OP_TIMEOUT_MS = 60_000;
/** USB transfer timeout the page opens its session with, unless a stage asks for longer. */
export const DEFAULT_TRANSFER_TIMEOUT_MS = 5_000;

/** Vite dev-server URL of <package>/dist/index.js for an absolute package path, or '' when none is given. */
export function fujimodFsUrl(pkg: string | undefined): string {
  if (!pkg) return '';
  const p = pkg.replaceAll('\\', '/').replace(/\/+$/, '').replace(/^\/+/, '');
  return `/@fs/${p}/dist/index.js`;
}

export class RelaySession implements CameraSession {
  readonly kind = 'relay';
  private queue: Pending[] = [];
  private inflight = new Map<number, Pending>();
  private waiters: ((p: Pending | null) => void)[] = [];
  private nextId = 1;
  private server = createServer((req, res) => void this.handle(req, res));
  private helloResolve?: (info: Record<string, unknown>) => void;
  readonly hello: Promise<Record<string, unknown>>;
  readonly port: number;
  readonly transferTimeoutMs: number;
  private readonly opTimeoutMs: number;

  constructor(port: number, opts: { transferTimeoutMs?: number } = {}) {
    this.port = port;
    this.transferTimeoutMs = opts.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS;
    // The relay must outwait the USB transfer it relays.
    this.opTimeoutMs = Math.max(OP_TIMEOUT_MS, this.transferTimeoutMs + 30_000);
    this.hello = new Promise((resolve) => (this.helloResolve = resolve));
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(this.port, '127.0.0.1', () => resolve()));
  }

  snippet(): string {
    return `await import('http://127.0.0.1:${this.port}/relay.mjs')`;
  }

  private cors(res: ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, x-usbloader-kind');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }

  private async body(req: IncomingMessage): Promise<Uint8Array> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return new Uint8Array(Buffer.concat(chunks));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.cors(res);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      if (req.method === 'OPTIONS') return void res.writeHead(204).end();
      if (url.pathname === '/relay.mjs') {
        const source = readFileSync(fileURLToPath(new URL('./browser-relay.ts', import.meta.url)), 'utf8');
        const code = stripTypeScriptTypes(source)
          .replace('__RELAY_BASE__', `http://127.0.0.1:${this.port}`)
          .replace("'__FUJIMOD_FS__'", () => JSON.stringify(fujimodFsUrl(process.env.FUJIMOD_JAVASCRIPT_PACKAGE)))
          .replace('__RELAY_TRANSFER_TIMEOUT_MS__', String(this.transferTimeoutMs));
        return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(code);
      }
      if (url.pathname === '/hello' && req.method === 'POST') {
        this.helloResolve?.(JSON.parse(new TextDecoder().decode(await this.body(req))) as Record<string, unknown>);
        return void res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      }
      if (url.pathname === '/next') {
        const p = this.queue.shift() ?? (await new Promise<Pending | null>((resolve) => {
          this.waiters.push(resolve);
          setTimeout(() => {
            const i = this.waiters.indexOf(resolve);
            if (i >= 0) {
              this.waiters.splice(i, 1);
              resolve(null);
            }
          }, 20_000);
        }));
        if (!p) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"op":"idle"}');
        this.inflight.set(p.id, p);
        p.timer = setTimeout(() => {
          this.inflight.delete(p.id);
          p.reject(new Error(`no answer from the camera page after ${this.opTimeoutMs / 1000}s (frozen camera?)`));
        }, this.opTimeoutMs);
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: p.id, ...p.op }));
      }
      const payload = /^\/payload\/(\d+)$/.exec(url.pathname);
      if (payload) {
        const p = this.inflight.get(Number(payload[1]));
        return void res.writeHead(p?.payload ? 200 : 404, { 'content-type': 'application/octet-stream' }).end(p?.payload ?? new Uint8Array());
      }
      const result = /^\/result\/(\d+)$/.exec(url.pathname);
      if (result && req.method === 'POST') {
        const p = this.inflight.get(Number(result[1]));
        const data = await this.body(req);
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        if (!p) return;
        this.inflight.delete(p.id);
        clearTimeout(p.timer);
        if (req.headers['x-usbloader-kind'] === 'bytes') p.resolve({ bytes: data });
        else {
          const json = JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown>;
          if (json.error) p.reject(new Error(String(json.error)));
          else p.resolve({ json });
        }
        return;
      }
      res.writeHead(404).end();
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  }

  private submit(op: Record<string, unknown>, payload?: Uint8Array): Promise<{ bytes?: Uint8Array; json?: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const p: Pending = { id: this.nextId++, op, payload, resolve, reject };
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(p);
      } else this.queue.push(p);
    });
  }

  async readPacket(address: number, length: number): Promise<Uint8Array> {
    if (length > XT1.maxRead) throw new Error('read larger than 248 bytes refused');
    const r = await this.submit({ op: 'read', address, length });
    if (!r.bytes || r.bytes.length !== length) throw new Error(`relay read returned ${r.bytes?.length ?? 0}/${length} bytes`);
    return r.bytes;
  }

  async writePacket(address: number, data: Uint8Array): Promise<void> {
    if (data.length > XT1.maxWrite) throw new Error('write larger than 256 bytes refused');
    await this.submit({ op: 'write', address, length: data.length }, data);
  }

  async research(tag: number): Promise<{ ok: boolean; detail: string }> {
    const r = await this.submit({ op: 'research', tag, command: XT1.researchCommand });
    return { ok: Boolean(r.json?.ok), detail: String(r.json?.detail ?? '') };
  }

  async readConfigByte(offset: number): Promise<number> {
    const r = await this.submit({ op: 'readConfig', offset, pageBytes: XT1.configPageBytes });
    return Number(r.json?.value);
  }

  async writeConfigByte(offset: number, value: number): Promise<void> {
    if (offset !== XT1.debugOffset) throw new Error('only the debug flag may be written');
    await this.submit({ op: 'writeConfig', offset, value, pageBytes: XT1.configPageBytes });
  }

  async close(): Promise<void> {
    try {
      await Promise.race([this.submit({ op: 'close' }), new Promise((r) => setTimeout(r, 5000).unref())]);
    } finally {
      this.server.closeAllConnections();
      this.server.close();
    }
  }
}
