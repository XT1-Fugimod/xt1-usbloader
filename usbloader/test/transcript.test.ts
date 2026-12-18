// The opt-in transcript recorder: a full simulated load through it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLoad } from '../load.ts';
import { INLINE_MAX, TranscriptRecorder, type Transcript } from '../transcript.ts';
import { XT1 } from '../xt1.ts';
import { sha256 } from '../util.ts';
import { fixtureContext } from './fixture.ts';

test('transcript: a recorded load behaves like an unrecorded one and logs every primitive', async () => {
  const plain = fixtureContext();
  assert.ok(await runLoad({ image: plain.ctx.image, session: plain.sim, logDir: plain.logDir, say: () => {} }));

  const { ctx, sim, logDir } = fixtureContext(plain.ctx.image);
  const rec = new TranscriptRecorder(sim, { transport: 'sim', imageSha256: ctx.image.imageSha256, maxRead: XT1.maxRead, maxWrite: XT1.maxWrite });
  const ok = await runLoad({ image: ctx.image, session: rec, logDir, say: () => {}, onStage: (s) => (rec.stage = s) });
  assert.ok(ok);

  // Same camera end state with and without the recorder.
  for (const h of ctx.image.hooks) assert.equal(sim.peek32(h.address), plain.sim.peek32(h.address));
  for (const r of ctx.image.regions) assert.deepEqual(sim.peek(r.address, r.size), plain.sim.peek(r.address, r.size));
  assert.equal(sim.state.researchCount, plain.sim.state.researchCount);
  assert.equal(sim.peek32(XT1.vtableSlot), XT1.stockFn);

  const ops = rec.ops;
  assert.deepEqual([...new Set(ops.map((o) => o.stage))], ['upload', 'ping', 'init', 'hooks']);
  // 1 ping + 3 init events + 3 hook phases = 7 stub runs, each a Research(0x10).
  const research = ops.filter((o) => o.op === 'research');
  assert.equal(research.length, 7);
  for (const r of research) assert.equal(r.op === 'research' && r.tag, XT1.researchTag);
  // Every Research is followed, before any other Research, by a vtable[3] restore.
  for (const r of research) {
    const restore = ops.slice(r.i + 1).find((o) => o.op === 'write' && o.address === XT1.vtableSlot);
    assert.ok(restore && restore.op === 'write' && restore.data.hex === 'b4950e01', 'stock pointer written back');
  }
  for (const o of ops) {
    if (o.op === 'read') assert.ok(o.length <= XT1.maxRead && o.length >= 1);
    if (o.op === 'write') assert.ok(o.length <= XT1.maxWrite && o.length >= 1);
    const p = o.op === 'read' ? o.reply : o.op === 'write' ? o.data : undefined;
    if (!p) continue;
    if (p.length <= INLINE_MAX) assert.equal(p.hex?.length, p.length * 2);
    else assert.ok(!p.hex && p.sha256?.length === 64, 'no binary over 128 bytes inline');
  }
  // The first region chunk is hashed, not inlined.
  const main = ctx.image.regions[0];
  const first = ops.find((o) => o.op === 'write' && o.address === main.address);
  assert.ok(first && first.op === 'write');
  assert.equal(first.data.sha256, sha256(main.bytes.subarray(0, XT1.maxWrite)));
  // Debug flag: set then restored in each of the four stages.
  assert.equal(ops.filter((o) => o.op === 'writeConfig' && o.value === 1).length, 4);
  assert.equal(ops.filter((o) => o.op === 'writeConfig' && o.value === 0).length, 4);

  const path = join(mkdtempSync(join(tmpdir(), 'usbloader-transcript-')), 'load.json');
  rec.write(path);
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Transcript;
  assert.equal(parsed.version, 1);
  assert.equal(parsed.ops.length, ops.length);
  assert.equal(parsed.limits.maxRead, 248);
});

test('transcript: errors are recorded and still thrown', async () => {
  const { ctx, sim } = fixtureContext();
  const rec = new TranscriptRecorder(sim, { transport: 'sim', imageSha256: ctx.image.imageSha256, maxRead: XT1.maxRead, maxWrite: XT1.maxWrite });
  rec.stage = 'probe';
  await assert.rejects(rec.readPacket(0x1000, 4), /debug flag off/);
  const last = rec.ops.at(-1);
  assert.ok(last && last.op === 'read' && /debug flag off/.test(last.error ?? ''));
});
