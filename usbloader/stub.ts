// The generic position-independent stub (source: stub.S) and its parameter block.
// The code holds no firmware address; addresses travel in the parameter block.
import { XT1 } from './xt1.ts';
import { hex } from './util.ts';

/** 94 A32 words assembled from stub.S (clang --target=armv7r-none-eabi). */
export const STUB_CODE: readonly number[] = [
  0xe92d4ff8, 0xe10fb000, 0xe59f4168, 0xe5940000, 0xe59f116c, 0xe1500001, 0x13a00009, 0x1a00004d,
  0xe3a00000, 0xe5840008, 0xe584000c, 0xe5946004, 0xe2845020, 0xe3a07000, 0xe1570006, 0x2a000043,
  0xe5958000, 0xe5950004, 0xe5951008, 0xe595200c, 0xe20830ff, 0xe3530001, 0x0a00000f, 0xe3530002,
  0x0a000013, 0xe3530003, 0x0a00001a, 0xe3530004, 0x0a00002b, 0xe3530005, 0x0a000030, 0xe3530006,
  0x0a000030, 0xe3a00002, 0xea000031, 0xe2877001, 0xe584700c, 0xe2855010, 0xeaffffe6, 0xe5903000,
  0xe1530001, 0x0afffff8, 0xe5843018, 0xe3a00001, 0xea000027, 0xe5801000, 0xe3c0001f, 0xe3a03000,
  0xee070f3e, 0xee073f9a, 0xee070f35, 0xee073f9a, 0xee073f95, 0xeaffffec, 0xe3510000, 0x0affffea,
  0xe0801001, 0xe3c0001f, 0xe1a09000, 0xee079f3e, 0xe2899020, 0xe1590001, 0x3afffffb, 0xe3a03000,
  0xee073f9a, 0xe1a09000, 0xee079f35, 0xe2899020, 0xe1590001, 0x3afffffb, 0xee073f9a, 0xee073f95,
  0xeaffffd9, 0xe1a09000, 0xe1a00001, 0xe1a01002, 0xe1a02428, 0xe12fff39, 0xe5840010, 0xeaffffd2,
  0xf10c0080, 0xeaffffd0, 0xe121f00b, 0xeaffffce, 0xe3a00000, 0xe5847014, 0xe5840008, 0xe121f00b,
  0xe59f1014, 0xe59f2014, 0xe5812000, 0xe5810004, 0xe3a00000, 0xe8bd8ff8,
];

export const PARAM_MAGIC = 0x4c425355; // "USBL"
export const PARAM_HEADER = 32;
export const OP_SIZE = 16;

export const Op = { check: 1, write: 2, cache: 3, call: 4, irqOff: 5, irqRestore: 6 } as const;
export type OpKind = (typeof Op)[keyof typeof Op];

export interface StubOp {
  kind: OpKind;
  a: number;
  b: number;
  c: number;
  /** Third CALL argument (24 bits). */
  imm?: number;
  /** Shown in logs. */
  note: string;
}

export const StubStatus: Record<number, string> = {
  0: 'ok',
  1: 'CHECK mismatch',
  2: 'unknown op',
  9: 'bad parameter magic',
};

export interface StubLayout {
  stub: number;
  param: number;
  signature: number;
  signatureValue: number;
}

export const DEFAULT_LAYOUT: StubLayout = {
  stub: XT1.stubAddress,
  param: XT1.paramAddress,
  signature: XT1.signatureAddress,
  signatureValue: XT1.signatureValue,
};

export function buildStub(layout: StubLayout): Uint8Array {
  const words = [...STUB_CODE, layout.param, layout.signature, layout.signatureValue, PARAM_MAGIC];
  const out = new Uint8Array(words.length * 4);
  const view = new DataView(out.buffer);
  words.forEach((w, i) => view.setUint32(i * 4, w >>> 0, true));
  return out;
}

export function buildParams(ops: StubOp[]): Uint8Array {
  const out = new Uint8Array(PARAM_HEADER + ops.length * OP_SIZE);
  const view = new DataView(out.buffer);
  view.setUint32(0, PARAM_MAGIC, true);
  view.setUint32(4, ops.length, true);
  ops.forEach((op, i) => {
    const imm = op.imm ?? 0;
    if (imm < 0 || imm > 0xffffff) throw new Error(`op ${i}: immediate out of range`);
    const o = PARAM_HEADER + i * OP_SIZE;
    view.setUint32(o, (op.kind | (imm << 8)) >>> 0, true);
    view.setUint32(o + 4, op.a >>> 0, true);
    view.setUint32(o + 8, op.b >>> 0, true);
    view.setUint32(o + 12, op.c >>> 0, true);
  });
  return out;
}

export interface ParamResult {
  status: number;
  done: number;
  lastResult: number;
  index: number;
  found: number;
}

export function readParamHeader(bytes: Uint8Array): ParamResult {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    status: v.getUint32(8, true),
    done: v.getUint32(12, true),
    lastResult: v.getUint32(16, true),
    index: v.getUint32(20, true),
    found: v.getUint32(24, true),
  };
}

export function describeOp(op: StubOp): string {
  const name = Object.entries(Op).find(([, v]) => v === op.kind)?.[0] ?? `op${op.kind}`;
  return `${name} ${hex(op.a)} ${hex(op.b)} ${hex(op.c)}${op.imm ? ` imm=${op.imm}` : ''} ${op.note}`.trim();
}
