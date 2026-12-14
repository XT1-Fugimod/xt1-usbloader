// Small shared helpers. No firmware facts here.
import { createHash } from 'node:crypto';

export const hex = (n: number): string => '0x' + (n >>> 0).toString(16).padStart(8, '0');

export function parseNumber(value: string | number): number {
  if (typeof value === 'number') return value >>> 0;
  const n = value.startsWith('0x') || value.startsWith('0X') ? parseInt(value, 16) : parseInt(value, 10);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${value}`);
  return n >>> 0;
}

export function sha256(...parts: Uint8Array[]): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest('hex');
}

export function u32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

export function le32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function firstDifference(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

export interface Range {
  address: number;
  size: number;
}

export const rangeEnd = (r: Range): number => r.address + r.size;

export function overlaps(a: Range, b: Range): boolean {
  return a.address < rangeEnd(b) && b.address < rangeEnd(a);
}

export function contains(outer: Range, inner: Range): boolean {
  return inner.address >= outer.address && rangeEnd(inner) <= rangeEnd(outer);
}
