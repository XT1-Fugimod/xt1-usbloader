// Runs in the FujiMod dev page (the URL `pnpm run dev` prints), served by relay.ts
// with its types stripped. It opens the camera's diagnostic session exactly like
// nand-dump/dump-nand-full.js and executes the primitives the CLI sends:
// readSinglePacket (<= 248 bytes), writeSinglePacket (<= 256), Research,
// configuration read/write of the debug byte. It holds no loader logic.
/* eslint-disable @typescript-eslint/no-explicit-any */

const BASE = '__RELAY_BASE__';
/** Vite /@fs/ URL of the fujimod JavaScript package, from $FUJIMOD_JAVASCRIPT_PACKAGE when relay.ts started ('' if unset). */
const FUJIMOD_FS: string = '__FUJIMOD_FS__';
// Filled by relay.ts: 5000 ms unless the stage asked for longer (bridge-test: >= 20 s).
const TRANSFER_TIMEOUT_MS = Number('__RELAY_TRANSFER_TIMEOUT_MS__') || 5000;
const MAX_READ = 248;
const MAX_WRITE = 256;
const log = (...a: unknown[]) => console.log('%c[usbloader]', 'color:#1565C0;font-weight:bold', ...a);

async function loadFujimod(): Promise<any> {
  let mod: any;
  try {
    mod = await import('fujimod' as string);
  } catch {}
  if (!mod?.usb) {
    const entries = performance
      .getEntriesByType('resource')
      .filter((e) => e.name.includes('fujimod') && e.name.endsWith('.js') && !e.name.includes('emulator') && !e.name.includes('simulation'));
    for (const e of entries) {
      try {
        const m = await import(e.name);
        if (m.usb) {
          mod = m;
          break;
        }
      } catch {}
    }
  }
  if (!mod?.usb) {
    for (const p of [FUJIMOD_FS, '/node_modules/.vite/deps/fujimod.js', '/@id/fujimod'].filter(Boolean)) {
      try {
        const m = await import(new URL(p, location.origin).href);
        if (m.usb) {
          mod = m;
          break;
        }
      } catch {}
    }
  }
  if (!mod?.usb) throw new Error('Cannot load fujimod');
  if (typeof mod.initialize === 'function') await mod.initialize();
  else if (typeof mod.default === 'function') await mod.default();
  return mod;
}

async function post(path: string, body: BodyInit, kind: 'bytes' | 'json'): Promise<void> {
  await fetch(BASE + path, { method: 'POST', body, headers: { 'x-usbloader-kind': kind, 'content-type': kind === 'bytes' ? 'application/octet-stream' : 'application/json' } });
}

async function main(): Promise<void> {
  const mod = await loadFujimod();
  const usb = mod.usb;
  const devices = await usb.discover(usb.DeviceFilter.Diagnostic);
  const device = devices.length > 0 ? devices[0] : await usb.requestDevice(usb.DeviceFilter.Diagnostic);
  if (!device) throw new Error('No camera');
  await device.open();
  const interfaces = await device.interfaces();
  const limits = new usb.FirmwareLimits(16384, 16384, 256, 4096);
  const options = new usb.TransferOptions(TRANSFER_TIMEOUT_MS, 65536);
  const session = await device.acquireSession(interfaces[0], limits, options, 'usbloader');
  options.free();
  limits.free();
  log('session open, relaying to', BASE, 'transfer timeout', TRANSFER_TIMEOUT_MS, 'ms');
  await post('/hello', JSON.stringify({ connected: new Date().toISOString() }), 'json');
  try {
    for (;;) {
      const op: any = await (await fetch(BASE + '/next')).json();
      if (op.op === 'idle') continue;
      try {
        if (op.op === 'read') {
          if (op.length > MAX_READ) throw new Error('read > 248 bytes refused');
          const d: Uint8Array = await session.readSinglePacket(op.address, op.length);
          await post(`/result/${op.id}`, new Uint8Array(d), 'bytes');
        } else if (op.op === 'write') {
          if (op.length > MAX_WRITE) throw new Error('write > 256 bytes refused');
          const data = new Uint8Array(await (await fetch(`${BASE}/payload/${op.id}`)).arrayBuffer());
          if (data.length !== op.length) throw new Error('payload length mismatch');
          await session.writeSinglePacket(op.address, data);
          await post(`/result/${op.id}`, '{"ok":true}', 'json');
        } else if (op.op === 'research') {
          const body = new Uint8Array(16);
          new DataView(body.buffer).setUint32(0, op.tag, true);
          const request = new usb.research.Request(new usb.research.CommandCode(op.command), body, 64);
          const reply = await session.researchCommand(request);
          await post(`/result/${op.id}`, JSON.stringify({ ok: true, detail: String(reply?.status ?? 'reply') }), 'json');
        } else if (op.op === 'readConfig') {
          const page = Math.floor(op.offset / op.pageBytes);
          const v = await session.readConfiguration(usb.ConfigurationView.Ram, page, op.offset % op.pageBytes, 1);
          await post(`/result/${op.id}`, JSON.stringify({ value: v[0] }), 'json');
        } else if (op.op === 'writeConfig') {
          if (op.offset !== 247) throw new Error('only the debug byte may be written');
          const page = Math.floor(op.offset / op.pageBytes);
          await session.writeConfiguration(usb.ConfigurationView.Ram, page, op.offset % op.pageBytes, new Uint8Array([op.value]));
          await post(`/result/${op.id}`, '{"ok":true}', 'json');
        } else if (op.op === 'close') {
          await post(`/result/${op.id}`, '{"ok":true}', 'json');
          break;
        }
      } catch (error) {
        await post(`/result/${op.id}`, JSON.stringify({ error: String(error) }), 'json');
      }
    }
  } finally {
    try {
      await session.release();
    } catch {}
    try {
      await device.close();
    } catch {}
    log('session closed');
  }
}

main().catch((e) => console.error('[usbloader]', e));
