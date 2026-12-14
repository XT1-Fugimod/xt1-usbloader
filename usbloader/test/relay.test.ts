// The camera transport, with a Node stand-in for the dev page driving a simulated camera.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fujimodFsUrl, RelaySession } from '../relay.ts';
import { ping, upload } from '../stages.ts';
import { Memory } from '../session.ts';
import { StageLog } from '../journal.ts';
import type { SimCamera } from '../sim.ts';
import { XT1 } from '../xt1.ts';
import { fixtureContext } from './fixture.ts';

/** What browser-relay.ts does, against a SimCamera instead of WebUSB. */
async function fakePage(base: string, sim: SimCamera): Promise<void> {
  const post = (path: string, body: BodyInit, kind: string) =>
    fetch(base + path, { method: 'POST', body, headers: { 'x-usbloader-kind': kind } });
  await post('/hello', '{"page":"fake"}', 'json');
  for (;;) {
    const op = (await (await fetch(base + '/next')).json()) as Record<string, number | string>;
    if (op.op === 'idle') continue;
    try {
      if (op.op === 'read') await post(`/result/${op.id}`, new Uint8Array(await sim.readPacket(op.address as number, op.length as number)), 'bytes');
      else if (op.op === 'write') {
        const data = new Uint8Array(await (await fetch(`${base}/payload/${op.id}`)).arrayBuffer());
        await sim.writePacket(op.address as number, data);
        await post(`/result/${op.id}`, '{"ok":true}', 'json');
      } else if (op.op === 'research') {
        const r = await sim.research(op.tag as number);
        await post(`/result/${op.id}`, JSON.stringify(r), 'json');
      } else if (op.op === 'readConfig') await post(`/result/${op.id}`, JSON.stringify({ value: await sim.readConfigByte(op.offset as number) }), 'json');
      else if (op.op === 'writeConfig') {
        await sim.writeConfigByte(op.offset as number, op.value as number);
        await post(`/result/${op.id}`, '{"ok":true}', 'json');
      } else if (op.op === 'close') {
        await post(`/result/${op.id}`, '{"ok":true}', 'json');
        return;
      }
    } catch (error) {
      await post(`/result/${op.id}`, JSON.stringify({ error: String(error) }), 'json');
    }
  }
}

test('relay: serves the page module and carries upload + ping end to end', async () => {
  const { ctx, sim } = fixtureContext();
  const port = 18000 + Math.floor(Math.random() * 2000);
  const relay = new RelaySession(port);
  await relay.listen();
  const base = `http://127.0.0.1:${port}`;
  const module = await (await fetch(base + '/relay.mjs')).text();
  assert.ok(module.includes(base), 'relay base substituted');
  assert.ok(!module.includes('__FUJIMOD_FS__'), 'fujimod package URL substituted');
  assert.ok(!/:\s*Promise<|as any\b/.test(module), 'types stripped');
  const page = fakePage(base, sim);
  await relay.hello;
  const memory = new Memory(relay);
  await upload({ ...ctx, memory, log: new StageLog('upload') }, { skipSpill: false });
  await ping({ ...ctx, memory: new Memory(relay), log: new StageLog('ping') });
  await assert.rejects(relay.readPacket(0, 249), /248/);
  await relay.close();
  await page;
  assert.equal(sim.peek32(XT1.vtableSlot), XT1.stockFn);
  assert.equal(sim.state.researchCount, 1);
});

test('relay: the fujimod package URL comes from FUJIMOD_JAVASCRIPT_PACKAGE, never a fixed path', () => {
  assert.equal(fujimodFsUrl(undefined), '');
  assert.equal(fujimodFsUrl(''), '');
  assert.equal(fujimodFsUrl('/home/u/fujimod/bindings/javascript/'), '/@fs/home/u/fujimod/bindings/javascript/dist/index.js');
  assert.equal(fujimodFsUrl('D:\\src\\fujimod\\bindings\\javascript'), '/@fs/D:/src/fujimod/bindings/javascript/dist/index.js');
});
