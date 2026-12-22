// The 'raf3607' watch set: the read-back of justjake/x70view#3607's RAF preview
// retries on the X-T1 (our reverse engineering of the X-T1 twin, "Camera test
// recipe" step 4). Read only, two packets: the last request pointer
// metadata_request_state 0x189799c + 0x28, then 200 bytes at that pointer
// (kept in DRAM by dramPointer, never followed into MMIO).
import { dramPointer } from './watch-pr3463.ts';
import { hex, u32 } from './util.ts';

export const RAF3607_FIRMWARE = {
  /** metadata_request_state 0x0189799c (retry routine 0x01ab5718), uncached alias; +0x28 = last request. */
  requestState: 0x4189799c,
  requestPointer: 0x28,
  /** Request: +0x04 attempts, +0x08 index, +0x20 history[16] {value,size}, +0xa0/+0xa4 channel width/height, +0xb0/+0xb8/+0xbc. */
  requestBytes: 0xc8,
  historyEntries: 16,
  previewWidth: 1920,
} as const;

const F = RAF3607_FIRMWARE;

export interface Raf3607Range {
  name: string;
  address: number;
  size: number;
  source: string;
}

export interface Raf3607Bytes {
  name: string;
  address: number;
  bytes: Uint8Array;
}

export function raf3607Plan(): { ranges: Raf3607Range[]; fields: Map<string, number>; missing: string[] } {
  return {
    ranges: [{ name: 'request-pointer', address: F.requestState + F.requestPointer, size: 4, source: 'firmware' }],
    fields: new Map(),
    missing: [],
  };
}

/** The request the pointer names, when it stays in DRAM. */
export function raf3607Followups(ranges: Raf3607Bytes[]): { name: string; address: number; size: number }[] {
  const r = ranges.find((x) => x.name === 'request-pointer');
  const at = dramPointer(r && r.bytes.length >= 4 ? u32(r.bytes, 0) : null, F.requestBytes);
  return at === null ? [] : [{ name: 'request', address: at, size: F.requestBytes }];
}

export interface Raf3607Decoded {
  request: string | null;
  attempts: number | null;
  index: number | null;
  /** Entries above index that are not zero. */
  history_dirty_above_index: number | null;
  width: number | null;
  height: number | null;
  desired: string | null;
  produced: string | null;
  error: string | null;
  /** 1920 wide: the last encode was the RAF preview. */
  preview: boolean | null;
  /** index <= |attempts| <= 15 and the history above index is clean. */
  in_bounds: boolean | null;
}

export function decodeRaf3607(ranges: Raf3607Bytes[]): Raf3607Decoded {
  const p = ranges.find((x) => x.name === 'request-pointer');
  const r = ranges.find((x) => x.name === 'request');
  const pointer = p && p.bytes.length >= 4 ? u32(p.bytes, 0) : null;
  if (!r || r.bytes.length < F.requestBytes)
    return { request: pointer === null ? null : hex(pointer), attempts: null, index: null, history_dirty_above_index: null, width: null, height: null, desired: null, produced: null, error: null, preview: null, in_bounds: null };
  const v = new DataView(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength);
  const attempts = v.getInt32(0x04, true);
  const index = v.getInt32(0x08, true);
  let dirty = 0;
  for (let i = Math.max(index + 1, 0); i < F.historyEntries; i++) {
    const value = v.getUint32(0x20 + 8 * i, true);
    const size = v.getUint32(0x24 + 8 * i, true);
    // The retry routine marks history[index+1].size = -1 (0x01ab57d8): not dirt.
    if (value || (size && !(i === index + 1 && size === 0xffffffff))) dirty++;
  }
  const width = v.getInt32(0xa0, true);
  const bound = Math.abs(attempts);
  return {
    request: pointer === null ? null : hex(pointer),
    attempts,
    index,
    history_dirty_above_index: dirty,
    width,
    height: v.getInt32(0xa4, true),
    desired: hex(v.getUint32(0xb0, true)),
    produced: hex(v.getUint32(0xb8, true)),
    error: hex(v.getUint32(0xbc, true)),
    preview: width === F.previewWidth,
    in_bounds: index >= 0 && index <= bound && bound <= F.historyEntries - 1 && dirty === 0,
  };
}

export function raf3607Line(d: Raf3607Decoded): string {
  const n = (x: number | null) => (x === null ? '?' : String(x));
  return [
    `req ${d.request ?? '?'}`,
    `attempts=${n(d.attempts)} index=${n(d.index)}${d.history_dirty_above_index ? ` dirty=${d.history_dirty_above_index}` : ''}`,
    `${n(d.width)}x${n(d.height)}${d.preview ? ' (preview)' : ''}`,
    `err=${d.error ?? '?'}`,
    d.in_bounds === null ? '?' : d.in_bounds ? 'in bounds' : 'OUT OF BOUNDS',
  ].join(' | ');
}
