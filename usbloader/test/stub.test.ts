import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildParams, buildStub, DEFAULT_LAYOUT, Op, OP_SIZE, PARAM_HEADER, PARAM_MAGIC, STUB_CODE } from '../stub.ts';
import { XT1 } from '../xt1.ts';
import { u32 } from '../util.ts';

const CODE_BYTES = STUB_CODE.length * 4;

/** Target of `ldr rX, [pc, #imm]` at word index i. */
const literalOf = (i: number): number => {
  const w = STUB_CODE[i];
  assert.equal(w & 0x0f7f0000, 0x051f0000, `word ${i} is an ldr pc-relative`);
  return i * 4 + 8 + (w & 0xfff);
};

test('pc-relative loads reach the four literals after the code', () => {
  assert.equal(literalOf(2), CODE_BYTES, 'param literal');
  assert.equal(literalOf(4), CODE_BYTES + 12, 'magic literal');
  const sig = STUB_CODE.indexOf(0xe59f1014);
  assert.equal(literalOf(sig), CODE_BYTES + 4, 'signature address literal');
  assert.equal(literalOf(sig + 1), CODE_BYTES + 8, 'signature value literal');
});

test('the stub code carries no firmware address', () => {
  const firmware: number[] = [XT1.vtableSlot, XT1.stockFn, ...XT1.forbiddenCalls, XT1.stubAddress, XT1.paramAddress, XT1.signatureAddress];
  for (const w of STUB_CODE) assert.ok(!firmware.includes(w), `word ${w.toString(16)}`);
  const stub = buildStub(DEFAULT_LAYOUT);
  assert.equal(stub.length, CODE_BYTES + 16);
  assert.equal(u32(stub, CODE_BYTES), XT1.paramAddress);
  assert.equal(u32(stub, CODE_BYTES + 4), XT1.signatureAddress);
  assert.equal(u32(stub, CODE_BYTES + 8), XT1.signatureValue);
  assert.equal(u32(stub, CODE_BYTES + 12), PARAM_MAGIC);
});

test('parameter block layout', () => {
  const p = buildParams([
    { kind: Op.check, a: 0x100, b: 0x200, c: 0, note: '' },
    { kind: Op.call, a: 0x1d00000, b: 1, c: 2, imm: 3, note: '' },
  ]);
  assert.equal(p.length, PARAM_HEADER + 2 * OP_SIZE);
  assert.equal(u32(p, 0), PARAM_MAGIC);
  assert.equal(u32(p, 4), 2);
  assert.equal(u32(p, PARAM_HEADER), Op.check);
  assert.equal(u32(p, PARAM_HEADER + 4), 0x100);
  assert.equal(u32(p, PARAM_HEADER + OP_SIZE), Op.call | (3 << 8));
  assert.throws(() => buildParams([{ kind: Op.call, a: 0, b: 0, c: 0, imm: 1 << 24, note: '' }]));
});

// LLVM tools from $LLVM_BIN when set, else from PATH. The test is skipped without them.
const llvm = (tool: string): string => (process.env.LLVM_BIN ? join(process.env.LLVM_BIN, tool) : tool);
const clang = llvm('clang');
const hasClang = spawnSync(clang, ['--version'], { stdio: 'ignore' }).status === 0;
test('STUB_CODE is what clang assembles from stub.S', { skip: !hasClang && 'clang not found (set LLVM_BIN or put clang on PATH)' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'usbloader-stub-'));
  const source = fileURLToPath(new URL('../stub.S', import.meta.url));
  const obj = join(dir, 'stub.o');
  const bin = join(dir, 'stub.bin');
  execFileSync(clang, ['--target=armv7r-none-eabi', '-mcpu=cortex-r5', '-Wno-deprecated', '-c', source, '-o', obj], { stdio: 'pipe' });
  execFileSync(llvm('llvm-objcopy'), ['-O', 'binary', '-j', '.text', obj, bin]);
  const bytes = new Uint8Array(readFileSync(bin));
  assert.equal(bytes.length, CODE_BYTES + 16);
  STUB_CODE.forEach((w, i) => assert.equal(u32(bytes, i * 4), w, `word ${i}`));
});
