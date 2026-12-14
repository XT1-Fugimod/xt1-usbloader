// The read-only watch stage against the simulated camera.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Memory, type CameraSession } from '../session.ts';
import { StageLog } from '../journal.ts';
import { RelaySession } from '../relay.ts';
import type { SimCamera } from '../sim.ts';
import { XT1 } from '../xt1.ts';
import { GRAPHICS_HEAP_BASE, WATCH_FIRMWARE, watch, watchPlan } from '../watch.ts';
import { groupDescriptor, movwMovtTarget, skipMeaning } from '../watch-matte.ts';
import { bindingNames, PRESS_STEPPED } from '../watch-controls.ts';
import { fixtureContext } from './fixture.ts';

// Symbols as in img-borders2-la2m1lcm, shifted to show they come from the ELF.
const SHIFT = 0x100;
const SYMBOLS: [string, number][] = [
  ['slot_owner', 0x41e7775c],
  ['x70_core1_refused', 0x41e77770],
  ['x70_still_passes_running', 0x41e77774],
  ['x70_still_arms', 0x41e79810],
  ['x70_still_runs', 0x41e79814],
  ['x70_still_timing', 0x41e79818],
  ['x70_effect_arena_returned', 0x41e79a58],
  ['x70_effect_arena_acquired', 0x41e79a5c],
  ['x70_effect_arena_failed', 0x41e79a68],
  ['x70_effect_arena_releases', 0x41e79a6c],
  ['x70_effect_arena_refusals', 0x41e79a70],
  ['x70_effect_arena_refused_owner', 0x41e79a74],
  ['x70_effect_arena_refused_by', 0x41e79a78],
  ['x70_effect_arena_quarantines', 0x41e79a7c],
  ['x70_grain_field_core1', 0x41e79a80],
  ['x70_grain_core1', 0x41e79aac],
  ['FM_CoreRows_core1', 0x41e79ae0],
  ['x70_effect_arena', 0x01e287e0],
  ['clarity_analysis_core1', 0x41e79c2c],
  ['x70_still_fused_core1', 0x41e79c6c],
  ['halation_core1', 0x41e8c714],
  ['halation_composite_core1', 0x41e8c8c8],
];
const sym = (name: string) => (SYMBOLS.find(([n]) => n === name) as [string, number])[1] + SHIFT;

class Spy implements CameraSession {
  readonly kind = 'spy';
  inner: SimCamera;
  reads: [number, number][] = [];
  writes = 0;
  configWrites: [number, number][] = [];
  onRead?: (address: number) => void;
  constructor(inner: SimCamera) {
    this.inner = inner;
  }
  readPacket(a: number, n: number) {
    this.reads.push([a, n]);
    this.onRead?.(a);
    return this.inner.readPacket(a, n);
  }
  async writePacket(a: number, d: Uint8Array) {
    this.writes++;
    return this.inner.writePacket(a, d);
  }
  research(tag: number) {
    return this.inner.research(tag);
  }
  readConfigByte(o: number) {
    return this.inner.readConfigByte(o);
  }
  writeConfigByte(o: number, v: number) {
    this.configWrites.push([o, v]);
    return this.inner.writeConfigByte(o, v);
  }
  close() {
    return this.inner.close();
  }
}

function setup() {
  const { ctx, sim, logDir } = fixtureContext();
  for (const [name, address] of SYMBOLS) ctx.image.symbols.set(name, address + SHIFT);
  // Camera state the summary decodes.
  sim.poke32(sym('x70_still_passes_running'), 1);
  sim.poke32(sym('x70_still_runs'), 7);
  sim.poke32(sym('x70_effect_arena_acquired'), 5);
  sim.poke32(sym('x70_effect_arena_returned'), 4);
  sim.poke32(sym('x70_effect_arena_failed'), 2);
  sim.poke32(sym('x70_effect_arena'), 0x42fc0000);
  sim.poke32(sym('halation_core1'), 1); // live
  for (let i = 0; i < 5; i++) {
    const o = WATCH_FIRMWARE.core1Slots + i * 20;
    sim.poke(o, new Uint8Array(20));
    sim.poke32(o + 4, 1);
  }
  sim.poke32(WATCH_FIRMWARE.core1Slots + 2 * 20 + 12, 3); // slot 2 busy
  sim.poke32(WATCH_FIRMWARE.core1Slots + 2 * 20 + 16, 0x6a00);
  // Graphics heap: sentinel -> A (free 0x1000) -> B (used 0x8000) -> C (free 0x3000) -> sentinel.
  const S = WATCH_FIRMWARE.graphicsHeap;
  const nodes = [
    { at: 0x42fbc800, size: 0x1000, free: 1 },
    { at: 0x42fbd800, size: 0x8000, free: 0 },
    { at: 0x42fc5800, size: 0x3000, free: 1 },
  ];
  sim.poke(S, new Uint8Array(32));
  sim.poke32(S + 4, nodes[0].at);
  nodes.forEach((n, i) => {
    sim.poke(n.at, new Uint8Array(32));
    sim.poke32(n.at + 4, i + 1 < nodes.length ? nodes[i + 1].at : S);
    sim.poke32(n.at + 20, n.at + 32);
    sim.poke32(n.at + 24, n.size);
    sim.poke32(n.at + 28, n.free);
  });
  const spy = new Spy(sim);
  let tick = 1000;
  spy.onRead = (a) => {
    if (a === WATCH_FIRMWARE.tick) sim.poke32(WATCH_FIRMWARE.tick, (tick += 50));
  };
  return { ctx: { ...ctx, memory: new Memory(spy), log: new StageLog('watch') }, sim, spy, logDir };
}

test('watch plan: ranges come from mods.elf symbols, firmware constants only for firmware', () => {
  const { ctx } = setup();
  const plan = watchPlan(ctx.image, 'full');
  const by = (n: string) => plan.ranges.find((r) => r.name === n);
  assert.equal(by('core1-job')?.address, sym('slot_owner'));
  assert.equal(by('core1-job')?.size, 28, 'grown to cover x70_still_passes_running');
  assert.equal(by('effect-arena')?.size, 180);
  assert.equal(by('arena-pointer')?.address, sym('x70_effect_arena'));
  assert.equal(by('halation_composite_core1')?.address, sym('halation_composite_core1'));
  assert.equal(by('core1-slots')?.address, 0x40b6cc30);
  assert.equal(by('tick')?.size, 4);
  assert.deepEqual(plan.missing, []);
  const bare = watchPlan({ symbols: new Map() }, 'short');
  assert.deepEqual(bare.ranges.map((r) => r.name), ['core1-slots', 'tick']);
  assert.equal(bare.missing.length, 4);
});

test('watch short: reads <= 248 bytes, writes no DRAM, decodes the summary, logs JSONL', async () => {
  const { ctx, sim, spy } = setup();
  const lines: string[] = [];
  const r = await watch(ctx, { set: 'short', intervalMs: 0, durationMs: 0, maxSamples: 3, onLine: (l) => lines.push(l) });
  assert.equal(r.samples, 3);
  assert.ok(spy.reads.length > 0);
  assert.ok(spy.reads.every(([, n]) => n <= XT1.maxRead), 'every packet <= 248 bytes');
  assert.ok(spy.reads.filter(([a]) => a === WATCH_FIRMWARE.tick).every(([, n]) => n === 4), 'MMIO tick read as 4 bytes');
  assert.equal(spy.writes, 0, 'no DRAM write');
  assert.equal(sim.state.written.length, 0);
  assert.ok(spy.configWrites.every(([o]) => o === XT1.debugOffset), 'only the debug flag');
  assert.equal(sim.state.debugFlag, 0, 'debug flag restored');
  assert.equal(lines.length, 3);
  assert.match(lines[1], /dtick=50 running=1 runs=7 arena acq=5 ret=4 fail=2 ptr=0x42fc0000\(gfx\) busy=2:k3\/0x00006a00/);
  const rows = readFileSync(r.jsonl as string, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 3);
  assert.equal(rows[0].decoded.tick_delta, null);
  assert.equal(rows[2].decoded.tick_delta, 50);
  assert.deepEqual(rows[0].decoded.busy_slots, [2]);
  assert.equal(rows[0].decoded.arena_in_graphics_heap, true);
  assert.equal(rows[0].ranges['arena-pointer'].hex, '0000fc42');
  assert.equal(rows[0].ranges['core1-job'].hex.length, 56);
  assert.equal(rows[0].decoded.core1_states.x70_grain_core1.live, 0xffffffff, 'untouched sim memory');
});

test('watch full: core-1 states and the graphics heap walk', async () => {
  const { ctx, spy } = setup();
  const lines: string[] = [];
  const r = await watch(ctx, { set: 'full', intervalMs: 0, durationMs: 0, maxSamples: 1, onLine: (l) => lines.push(l) });
  assert.ok(spy.reads.every(([, n]) => n <= XT1.maxRead));
  assert.equal(spy.writes, 0);
  const row = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim());
  assert.equal(row.decoded.graphics_free_bytes, 0x4000);
  assert.equal(row.decoded.graphics_largest_free, 0x3000);
  assert.equal(row.decoded.graphics_nodes, 3);
  assert.equal(row.decoded.graphics_walk_end, 'sentinel');
  assert.equal(row.decoded.core1_states.halation_core1.live, 1);
  assert.match(lines[0], /gfx-maxfree=0x00003000/);
  assert.ok(GRAPHICS_HEAP_BASE <= 0x42fc0000);
});

test('watch: the heap walk stops at 64 nodes on a list that never ends', async () => {
  const { ctx, sim, spy } = setup();
  // A chain of 100 nodes with no way back to the sentinel.
  const S = WATCH_FIRMWARE.graphicsHeap;
  sim.poke32(S + 4, 0x43000000);
  for (let i = 0; i < 100; i++) sim.poke32(0x43000000 + i * 32 + 4, 0x43000000 + (i + 1) * 32);
  const r = await watch(ctx, { set: 'full', intervalMs: 0, durationMs: 0, maxSamples: 1 });
  const row = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim());
  assert.equal(row.decoded.graphics_nodes, 64);
  assert.equal(row.decoded.graphics_walk_end, 'cap');
  assert.equal(spy.reads.filter(([a]) => a >= 0x43000000 && a < 0x43001000).length, 64);
});

test('watch: the heap walk never follows a link into MMIO', async () => {
  const { ctx, sim, spy } = setup();
  sim.poke32(WATCH_FIRMWARE.graphicsHeap + 4, 0xffffffff);
  const r = await watch(ctx, { set: 'full', intervalMs: 0, durationMs: 0, maxSamples: 1 });
  const row = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim());
  assert.equal(row.decoded.graphics_walk_end, 'bad-link');
  assert.equal(row.decoded.graphics_nodes, 0);
  assert.ok(!spy.reads.some(([a]) => a === 0xffffffff));
});

test('watch: an abort stops the sampling and restores the debug flag', async () => {
  const { ctx, sim } = setup();
  const controller = new AbortController();
  let n = 0;
  const r = await watch(ctx, {
    set: 'short',
    intervalMs: 60_000,
    durationMs: 0,
    signal: controller.signal,
    onLine: () => {
      if (++n === 2) controller.abort();
      else setTimeout(() => controller.abort(), 10);
    },
  });
  assert.equal(r.stoppedBy, 'interrupt');
  assert.equal(r.samples, 1);
  assert.equal(sim.state.debugFlag, 0);
});

test('watch over the relay: one connection, closed cleanly', async () => {
  const { ctx, sim } = setup();
  const port = 20000 + Math.floor(Math.random() * 2000);
  const relay = new RelaySession(port);
  await relay.listen();
  const base = `http://127.0.0.1:${port}`;
  let maxRead = 0;
  let writes = 0;
  const page = (async () => {
    const post = (path: string, body: BodyInit, kind: string) => fetch(base + path, { method: 'POST', body, headers: { 'x-usbloader-kind': kind } });
    await post('/hello', '{}', 'json');
    for (;;) {
      const op = (await (await fetch(base + '/next')).json()) as Record<string, number | string>;
      if (op.op === 'idle') continue;
      if (op.op === 'read') {
        maxRead = Math.max(maxRead, op.length as number);
        await post(`/result/${op.id}`, new Uint8Array(await sim.readPacket(op.address as number, op.length as number)), 'bytes');
      } else if (op.op === 'readConfig') await post(`/result/${op.id}`, JSON.stringify({ value: await sim.readConfigByte(op.offset as number) }), 'json');
      else if (op.op === 'writeConfig') {
        await sim.writeConfigByte(op.offset as number, op.value as number);
        await post(`/result/${op.id}`, '{"ok":true}', 'json');
      } else if (op.op === 'close') {
        await post(`/result/${op.id}`, '{"ok":true}', 'json');
        return;
      } else {
        writes++;
        await post(`/result/${op.id}`, JSON.stringify({ error: 'unexpected op' }), 'json');
      }
    }
  })();
  await relay.hello;
  const r = await watch({ ...ctx, memory: new Memory(relay) }, { set: 'full', intervalMs: 0, durationMs: 0, maxSamples: 2 });
  await relay.close();
  await page;
  assert.equal(r.samples, 2);
  assert.ok(maxRead > 0 && maxRead <= XT1.maxRead);
  assert.equal(writes, 0, 'only reads and the debug flag');
  assert.equal(sim.state.written.length, 0);
  assert.equal(sim.state.debugFlag, 0);
});

// ── set 'matte' ─────────────────────────────────────────────────────────────

// Addresses as in img-arenafix-yymtw8qf (+ the diagnostics of img-mattefix), shifted.
const MATTE: [string, number][] = [
  ['Matte_shots', 0x41e9eca8],
  ['Matte_lastStatus', 0x41e9ecac],
  ['Matte_lastWidth', 0x41e9eca0],
  ['Matte_lastHeight', 0x41e9eca4],
  ['Matte_composeCalls', 0x41e9ecb0],
  ['Matte_skipStatus', 0x41e9ecb4],
  ['Matte_lastSelected', 0x41e9ecb8],
  ['Matte_lastEvents', 0x41e9ecbc],
  ['Matte_lastReserve', 0x41e9ecc0],
  ['Matte_lastInput', 0x41e9ecc4],
  ['Matte_lastPacket', 0x41e9ecf0],
  ['Matte_enabled', 0x41e9eb70],
  ['Matte_colorSetting', 0x41e9eb74],
  ['Matte_borderSetting', 0x41e9eb78],
  ['Matte_shrinkSetting', 0x41e9eb7c],
  ['Matte_ratioWidth', 0x41e9eb80],
  ['Matte_ratioHeight', 0x41e9eb82],
  ['x70_still_arms', 0x41e79810],
  ['x70_still_runs', 0x41e79814],
  ['record_object_group_state', 0x017d3a70],
  ['record_group_reservations', 0x017d3a78],
  ['ui_input_settings', 0x00c3142c],
  ['plane', 0x01e4be68],
  ['compose_slot', 0x01e31fd4],
  ['record_group_object_records', 0x017d9e2c],
];
const REGISTERED = 0x41e87bac;

function matteSetup() {
  const { ctx, sim, spy } = setup();
  for (const [name, address] of MATTE) ctx.image.symbols.set(name, address);
  // FM_MatteCapture_current: push; add; movw r3, #0x7bac; movt r3, #0x41e8; ldr r0, [r3]
  const main = ctx.image.regions[0];
  const fn = main.address + 0x1a00;
  ctx.image.symbols.set('FM_MatteCapture_current', fn);
  const code = [0xe52db004, 0xe28db000, 0xe3073bac, 0xe34431e8, 0xe5930000];
  const view = new DataView(main.bytes.buffer, main.bytes.byteOffset);
  code.forEach((w, i) => view.setUint32(0x1a00 + i * 4, w, true));
  const at = (name: string) => (MATTE.find(([n]) => n === name) as [string, number])[1];
  sim.poke32(at('Matte_composeCalls'), 3);
  sim.poke32(at('Matte_shots'), 0);
  sim.poke32(at('Matte_skipStatus'), 0x50001);
  sim.poke32(at('Matte_lastSelected'), 4);
  sim.poke32(at('Matte_lastReserve'), 1);
  sim.poke32(at('Matte_lastInput'), 3456);
  sim.poke32(at('Matte_lastInput') + 8, 2304);
  sim.poke32(at('Matte_enabled'), 1);
  sim.poke32(at('Matte_borderSetting'), 1010);
  sim.poke32(at('Matte_shrinkSetting'), 1);
  sim.poke(at('Matte_ratioWidth'), new Uint8Array([1, 0, 1, 0]));
  sim.poke32(at('record_object_group_state'), 1);
  sim.poke(at('record_group_reservations') + 34 * 60, new Uint8Array(60));
  sim.poke(at('record_group_reservations') + 34 * 60, new Uint8Array([0xff, 0x80]));
  sim.poke32(at('ui_input_settings') + 0xe4, 0);
  sim.poke32(at('ui_input_settings') + 0x0c, 0);
  sim.poke32(REGISTERED, 0x01e0a000);
  // Two live stock records, then the end marker (frame 0).
  const rec = at('record_group_object_records');
  sim.poke(rec, new Uint8Array(44 * 3));
  sim.poke32(rec, 0xffff); // frame -1
  sim.poke32(rec + 4, 38);
  sim.poke32(rec + 12, 140);
  sim.poke32(rec + 20, 0x6002e100);
  sim.poke32(rec + 24, 0x1971e0);
  sim.poke32(rec + 44, 3);
  sim.poke32(rec + 44 + 4, 21);
  sim.poke32(rec + 44 + 12, 1);
  sim.poke32(rec + 44 + 20, 0x4e620bc0);
  sim.poke32(rec + 44 + 24, 0x1f7a600);
  const g = groupDescriptor(34, 1);
  sim.poke32(g, 0x83);
  sim.poke32(g + 4, 450);
  sim.poke32(g + 8, 0);
  sim.poke32(g + 12, 0x013dac70);
  return { ctx, sim, spy };
}

test('watch matte: plan from mods.elf, registered from the movw/movt of FM_MatteCapture_current', () => {
  const { ctx } = matteSetup();
  const plan = watchPlan(ctx.image, 'matte');
  const by = (n: string) => plan.ranges.find((r) => r.name === n);
  assert.deepEqual(plan.missing, []);
  assert.equal(movwMovtTarget(ctx.image, 'FM_MatteCapture_current'), REGISTERED);
  assert.equal(by('matte-registered')?.address, REGISTERED);
  assert.equal(by('matte-counters')?.address, 0x41e9eca0);
  assert.equal(by('matte-counters')?.size, 24);
  assert.equal(by('group34-reserved')?.address, 0x017d3a78 + 34 * 60);
  assert.equal(by('matte-plane-state')?.address, 0x01e4be68 + 2232);
  assert.ok(plan.ranges.every((r) => r.size > 0 && (r.size <= 4 * 248 || r.name === 'overlap-records')));
  assert.equal(by('overlap-records')?.size, 48 * 44, 'read in <= 248-byte packets by Memory.read');
  // An image without the diagnostics still plans (they are optional).
  const old = new Map(ctx.image.symbols);
  for (const s of ['Matte_lastSelected', 'Matte_lastEvents', 'Matte_lastReserve', 'Matte_lastInput', 'Matte_lastPacket']) old.delete(s);
  assert.deepEqual(watchPlan({ symbols: old, regions: ctx.image.regions }, 'matte').missing, []);
});

test('watch matte: reads <= 248 bytes, no DRAM write, decodes why matte skipped', async () => {
  const { ctx, sim, spy } = matteSetup();
  const lines: string[] = [];
  const r = await watch(ctx, { set: 'matte', intervalMs: 0, durationMs: 0, maxSamples: 2, onLine: (l) => lines.push(l) });
  assert.equal(r.samples, 2);
  assert.ok(spy.reads.every(([, n]) => n <= XT1.maxRead), 'every packet <= 248 bytes');
  assert.equal(spy.writes, 0, 'no DRAM write');
  assert.equal(sim.state.written.length, 0);
  assert.equal(sim.state.debugFlag, 0, 'debug flag restored');
  assert.ok(spy.reads.some(([a, n]) => a === groupDescriptor(34, 1) && n === 16), 'group 34 descriptor of the selected set');
  const row = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim().split('\n')[1]);
  const m = row.decoded.matte;
  assert.equal(m.compose_calls, 3);
  assert.equal(m.skip_status, '0x00050001');
  assert.match(m.skip_meaning, /reservation failed \(1\)/);
  assert.equal(m.record_set, 1);
  assert.equal(m.group34.count, 450);
  assert.equal(m.group34_reserved_slots, 9);
  assert.equal(m.registered, '0x01e0a000');
  assert.equal(m.settings.ratio, '1:1');
  assert.equal(m.settings.border, 1010);
  assert.equal(m.ui.ccd_raw, 0);
  assert.equal(m.diagnostics.selected_at_compose, 4);
  assert.equal(m.diagnostics.reserve_status, 1);
  assert.deepEqual(m.records, [
    { frame: -1, group: 38, code: 140, kind: 0, start: '0x6002e100', bytes: 0x1971e0 },
    { frame: 3, group: 21, code: 1, kind: 0, start: '0x4e620bc0', bytes: 0x1f7a600 },
  ]);
  assert.deepEqual(m.diagnostics.input.slice(0, 3), [3456, 0xffffffff, 2304]);
  assert.match(lines[0], /calls=3 shots=0 skip=0x00050001 .*set=1 g34=450\/9held reg=0x01e0a000 on=1 border=1010 ratio=1:1 shrink=1 ccd_raw=0 cont=0 records=2 at-compose set=4 in=3456x2304 reserve=1/);
});

test('watch matte: skip status meanings', () => {
  assert.match(skipMeaning(0x20000), /policy disabled/);
  assert.match(skipMeaning(0x21000), /UNKNOWN-ccd_raw/);
  assert.match(skipMeaning(0x20200), /RAW\+JPEG/);
  assert.match(skipMeaning(0x30001), /Resize packet refused/);
  assert.match(skipMeaning(0x4ffea), /geometry refused \(-22\)/);
  assert.match(skipMeaning(0x50002), /not canonical/);
  assert.match(skipMeaning(0x50ff0), /\(-16\)/);
  assert.equal(skipMeaning(null), '?');
});

// ── set 'focus' ─────────────────────────────────────────────────────────────

// Addresses as in img-focusfix-3hi440dt.
const FOCUS: [string, number][] = [
  ['FM_focusBkt_enabled', 0x41ea1080], ['FM_focusBkt_frames', 0x41ea1084], ['FM_focusBkt_step', 0x41ea1088],
  ['FM_focusBkt_interval', 0x41ea108c], ['FM_focusBkt_mode', 0x41ea1090], ['FM_focusBkt_start', 0x41ea1094],
  ['FM_focusBkt_startSet', 0x41ea1098], ['FM_focusBkt_end', 0x41ea109c], ['FM_focusBkt_endSet', 0x41ea10a0],
  ['FM_focusBkt_guide', 0x41ea10a4],
  ['FM_focusBkt_taken', 0x41ea11c0], ['FM_focusBkt_fired', 0x41ea11c4], ['FM_focusBkt_last_position', 0x41ea11c8],
  ['FM_focusBkt_last_move', 0x41ea11cc], ['FM_focusBkt_infinity', 0x41ea11d0], ['FM_focusBkt_runFrames', 0x41ea11d4],
  ['FM_focusBkt_runUnits', 0x41ea11d8], ['FM_focusBkt_fnumber', 0x41ea11dc], ['FM_focusBkt_seen', 0x41ea11e0],
  ['FM_focusBkt_dof', 0x41ea11e4], ['FM_focusBkt_fallback', 0x41ea11e8], ['FM_focusBkt_first', 0x41ea11ec],
  ['FM_focusBkt_phase', 0x41ea11f0], ['FM_focusBkt_polls', 0x41ea11f4], ['FM_focusBkt_stop', 0x41ea11f8],
  ['FM_focusBkt_held', 0x41ea11fc], ['FM_focusBkt_after', 0x41ea1200], ['FM_focusBkt_planned', 0x41ea1204],
  ['FocusBkt_prompt', 0x41ea1208], ['FocusBkt_plan_text', 0x41ea1228],
  ['fm_on_counters_FM_PictureSaved_saved', 0x01e4c958], ['fm_on_counters_FM_PictureExposed_exposed', 0x01e4c940],
  ['ui_input_settings', 0x00c3142c], ['storage_file_context_slot', 0x00bdf858],
];
const FOCUS_STATICS = { left: 0x01e4c960, step: 0x01e4c964, ready: 0x01e4c95c };
const STORAGE_CONTEXT = 0x40d00000;

function focusSetup() {
  const { ctx, sim, spy } = setup();
  for (const [name, address] of FOCUS) ctx.image.symbols.set(name, address);
  // Each prompt.c accessor: ldr r3, [pc, #0x4]; ldr r0, [r3]; bx lr; .word <static>
  const main = ctx.image.regions[0];
  const view = new DataView(main.bytes.buffer, main.bytes.byteOffset);
  ([['FocusBkt_showLeft', FOCUS_STATICS.left], ['FocusBkt_showPrompt', FOCUS_STATICS.step], ['FocusBkt_readyFrames', FOCUS_STATICS.ready]] as const)
    .forEach(([fn, target], i) => {
      const o = 0x1a00 + i * 0x10;
      ctx.image.symbols.set(fn, main.address + o);
      [0xe59f3004, 0xe5930000, 0xe12fff1e, target].forEach((w, j) => view.setUint32(o + j * 4, w, true));
    });
  // The save hook words: one installed, one still stock.
  const saveHooks = [
    { address: 0x008d1c4c, old: 0xebffff14, new: 0xeb533773, symbol: 'storage_file_complete_step+0x5c' },
    { address: 0x008d1d24, old: 0xebfffede, new: 0xeb53373d, symbol: 'storage_file_complete_step_async+0x5c' },
  ];
  for (const h of saveHooks) ctx.image.hooks.push({ ...h, kind: 'bl', phase: 'main', siteKind: 'code', mod: 'lib-capture-sequence/exr2' });
  sim.poke32(0x008d1c4c, 0xeb533773);
  sim.poke32(0x008d1d24, 0xebfffede);
  const at = (name: string) => (FOCUS.find(([n]) => n === name) as [string, number])[1];
  for (const [name, address] of FOCUS) if (name.startsWith('FM_focusBkt_')) sim.poke32(address, 0);
  sim.poke32(at('FM_focusBkt_enabled'), 1);
  sim.poke32(at('FM_focusBkt_frames'), 5);
  sim.poke32(at('FM_focusBkt_guide'), 3);
  sim.poke32(at('FM_focusBkt_stop'), 5);
  sim.poke32(at('FM_focusBkt_last_move'), -25 >>> 0);
  sim.poke32(at('fm_on_counters_FM_PictureSaved_saved'), 2);
  sim.poke(at('FocusBkt_prompt'), new TextEncoder().encode('READY, PRESS SHUTTER\0'));
  sim.poke32(FOCUS_STATICS.left, 4);
  sim.poke32(FOCUS_STATICS.step, 3);
  sim.poke32(at('ui_input_settings') + 0xcc, 0);
  sim.poke32(at('ui_input_settings') + 0x0c, 0);
  sim.poke32(at('storage_file_context_slot'), STORAGE_CONTEXT);
  sim.poke32(STORAGE_CONTEXT + 0x1fc, 1234);
  return { ctx, sim, spy };
}

test('watch focus: plan from mods.elf, statics from literal loads, save hooks from the manifest', () => {
  const { ctx } = focusSetup();
  const plan = watchPlan(ctx.image, 'focus');
  const by = (n: string) => plan.ranges.find((r) => r.name === n);
  assert.deepEqual(plan.missing, []);
  assert.equal(by('focus-settings')?.address, 0x41ea1080);
  assert.equal(by('focus-series')?.address, 0x41ea11c0);
  assert.equal(by('focus-series')?.size, 0x48);
  assert.equal(by('left')?.address, FOCUS_STATICS.left);
  assert.equal(by('prompt_step')?.address, FOCUS_STATICS.step);
  assert.equal(by('ui-focus-mode')?.address, 0x00c314f8);
  assert.equal(plan.focus?.hooks.length, 2);
  assert.ok(plan.ranges.every((r) => r.size > 0 && r.size <= 248));
});

test('watch focus: reads <= 248 bytes, no DRAM write, decodes the series state', async () => {
  const { ctx, sim, spy } = focusSetup();
  const lines: string[] = [];
  const r = await watch(ctx, { set: 'focus', intervalMs: 0, durationMs: 0, maxSamples: 2, onLine: (l) => lines.push(l) });
  assert.equal(r.samples, 2);
  assert.ok(spy.reads.every(([, n]) => n <= XT1.maxRead), 'every packet <= 248 bytes');
  assert.equal(spy.writes, 0, 'no DRAM write');
  assert.equal(sim.state.written.length, 0);
  assert.equal(sim.state.debugFlag, 0, 'debug flag restored');
  assert.ok(spy.reads.some(([a, n]) => a === STORAGE_CONTEXT + 0x1fc && n === 4), 'file count through the storage slot');
  const row = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim().split('\n')[1]);
  const f = row.decoded.focus;
  assert.equal(f.settings.enabled, 1);
  assert.equal(f.series.stop, 5);
  assert.equal(f.series.last_move, -25);
  assert.match(f.stop_meaning, /no file/);
  assert.equal(f.counters.saved, 2);
  assert.equal(f.ui.manual, true);
  assert.equal(f.file_count, 1234);
  assert.equal(f.prompt.left, 4);
  assert.equal(f.prompt.text, 'READY, PRESS SHUTTER');
  assert.deepEqual(f.hooks.map((h: { installed: boolean }) => h.installed), [true, false]);
  assert.match(lines[0], /on=1 mode=0 frames=5 guide=3 fm=0\(MF\) cont=0 files=1234 saved#=2 hooks=ok\/STOCK\(0xebfffede\) .*stop=5 .*left=4 "READY, PRESS SHUTTER"/);
});

// ── set 'controls' ──────────────────────────────────────────────────────────

// Addresses as in img-mattefix2-2pw0c58x (the two diagnostics words follow).
const CONTROLS: [string, number][] = [
  ['fujimod_bindings', 0x41e8b3d4], ['fujimod_binding_notch', 0x41e8b3e4], ['fujimod_input_owned', 0x41e8b3f4],
  ['fujimod_binding_actions_applied', 0x41e8b518], ['fujimod_binding_button_held', 0x41e8b51c],
  ['fujimod_binding_last_key', 0x41e8b52c], ['fujimod_binding_last_press', 0x41e8b530],
  ['bindings_indicator_setting', 0x41e8b5d0], ['bindings_indicator_key', 0x41e8b5d4], ['bindings_indicator_shown', 0x41e8b5d8],
  ['bindings_trigger_status', 0x41e8b4c0],
];

function controlsSetup() {
  const { ctx, sim, spy } = setup();
  for (const [name, address] of CONTROLS) ctx.image.symbols.set(name, address);
  // fujimod_binding_names in .rodata: 40 entries, only 0 and 39 named here.
  const main = ctx.image.regions[0];
  const table = 0x1c00, text = 0x1e00;
  const view = new DataView(main.bytes.buffer, main.bytes.byteOffset);
  const names: [number, string][] = [[0, 'stock'], [39, 'next_framing_guideline']];
  let at = text;
  for (let i = 0; i < 40; i++) view.setUint32(table + 4 * i, 0, true);
  for (const [i, name] of names) {
    view.setUint32(table + 4 * i, main.address + at, true);
    main.bytes.set(new TextEncoder().encode(name + '\0'), at);
    at += 32;
  }
  ctx.image.symbols.set('fujimod_binding_names', main.address + table);
  const a = (name: string) => (CONTROLS.find(([n]) => n === name) as [string, number])[1];
  for (const [, address] of CONTROLS) sim.poke(address, new Uint8Array(16));
  for (let i = 0; i < 4; i++) sim.poke32(a('fujimod_binding_notch') + 4 * i, -1 >>> 0);
  sim.poke32(a('fujimod_bindings') + 8, 39); // Fn1 -> NEXT FRAMING GUIDELINE
  sim.poke32(a('fujimod_binding_actions_applied'), 1);
  sim.poke32(a('fujimod_binding_last_key'), 548 | (0x80 << 16)); // Fn1 released
  sim.poke32(a('fujimod_binding_last_press'), ((2 << 24) | (39 << 16) | PRESS_STEPPED) >>> 0);
  return { ctx, sim, spy };
}

test('watch controls: plan from mods.elf, one read for the bindings block, names from the image', () => {
  const { ctx } = controlsSetup();
  const plan = watchPlan(ctx.image, 'controls');
  assert.deepEqual(plan.missing, []);
  const block = plan.ranges.find((r) => r.name === 'bindings');
  assert.equal(block?.address, 0x41e8b3d4);
  assert.ok(plan.ranges.every((r) => r.size > 0 && r.size <= 248));
  const names = bindingNames(ctx.image);
  assert.equal(names[0], 'stock');
  assert.equal(names[39], 'next_framing_guideline');
});

test('watch controls: reads <= 248 bytes, no DRAM write, decodes bindings and the last press', async () => {
  const { ctx, sim, spy } = controlsSetup();
  const lines: string[] = [];
  const r = await watch(ctx, { set: 'controls', intervalMs: 0, durationMs: 0, maxSamples: 2, onLine: (l) => lines.push(l) });
  assert.equal(r.samples, 2);
  assert.ok(spy.reads.every(([, n]) => n <= XT1.maxRead), 'every packet <= 248 bytes');
  assert.equal(spy.writes, 0, 'no DRAM write');
  assert.equal(sim.state.written.length, 0);
  assert.equal(sim.state.debugFlag, 0, 'debug flag restored');
  const row = JSON.parse(readFileSync(r.jsonl as string, 'utf8').trim().split('\n')[1]);
  const c = row.decoded.controls;
  assert.deepEqual(c.controls.map((x: { action: string }) => x.action), ['DEFAULT', 'DEFAULT', 'next_framing_guideline', 'DEFAULT']);
  assert.deepEqual(c.last_key, { code: 548, key: 'Fn1', phase: 'release' });
  assert.equal(c.last_press.control, 'fn1_button');
  assert.equal(c.last_press.action, 'next_framing_guideline');
  assert.match(c.last_press.outcome, /stepped/);
  assert.equal(c.applied, 1);
  assert.match(lines[0], /fn1=next_framing_guideline .*key=Fn1\/release press=fn1_button:next_framing_guideline stepped.* applied=1/);
});
