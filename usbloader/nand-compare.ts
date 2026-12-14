// Compare two independent NAND reads of the same X-T1, page by page (2048 bytes).
// Offline, read-only: it only reads the two files.
//
//   node usbloader/nand-compare.ts <first.bin> <second.bin>
//
// Each page is identical, "erased on one side" (one read is all 0xFF: a block
// the firmware erased or wrote between the reads, or a page the dump tool
// marked BAD and filled with 0xFF), or "DATA DIFFERS" (both reads hold data and
// they differ). A backup is validated when the size is 128 MiB on both sides,
// page 0 carries the boot magic, and no page has data that differs.
import { openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PAGE_BYTES = 2048;
export const PAGES_PER_BLOCK = 64;
export const TOTAL_BYTES = 65536 * PAGE_BYTES;
export const BOOT_MAGIC = [0x55, 0xaa, 0xff, 0x00, 0x67, 0x45, 0x23, 0x01];

export type PageVerdict = 'identical' | 'erased-one-side' | 'data-differs';

const erased = (p: Uint8Array): boolean => p.every((b) => b === 0xff);

export function comparePage(a: Uint8Array, b: Uint8Array): PageVerdict {
  if (a.length === b.length && a.every((x, i) => x === b[i])) return 'identical';
  if (erased(a) || erased(b)) return 'erased-one-side';
  return 'data-differs';
}

export interface NandComparison {
  sizes: [number, number];
  pages: number;
  identical: number;
  erasedOneSide: number;
  dataDiffers: number[];
  blocksWithErasedOneSide: number[];
  bootMagic: [boolean, boolean];
  validated: boolean;
}

export function compareReads(read: (side: 0 | 1, offset: number, into: Uint8Array) => number, sizes: [number, number]): NandComparison {
  const pages = Math.floor(Math.min(...sizes) / PAGE_BYTES);
  const a = new Uint8Array(PAGE_BYTES);
  const b = new Uint8Array(PAGE_BYTES);
  const out: NandComparison = { sizes, pages, identical: 0, erasedOneSide: 0, dataDiffers: [], blocksWithErasedOneSide: [], bootMagic: [false, false], validated: false };
  const blocks = new Set<number>();
  for (let p = 0; p < pages; p++) {
    read(0, p * PAGE_BYTES, a);
    read(1, p * PAGE_BYTES, b);
    if (p === 0) out.bootMagic = [BOOT_MAGIC.every((m, i) => a[i] === m), BOOT_MAGIC.every((m, i) => b[i] === m)];
    const v = comparePage(a, b);
    if (v === 'identical') out.identical++;
    else if (v === 'erased-one-side') {
      out.erasedOneSide++;
      blocks.add(Math.floor(p / PAGES_PER_BLOCK));
    } else out.dataDiffers.push(p);
  }
  out.blocksWithErasedOneSide = [...blocks];
  out.validated = sizes[0] === TOTAL_BYTES && sizes[1] === TOTAL_BYTES && out.bootMagic[0] && out.bootMagic[1] && out.dataDiffers.length === 0;
  return out;
}

function main(argv: string[]): number {
  if (argv.length !== 2) {
    process.stderr.write('usage: node usbloader/nand-compare.ts <first.bin> <second.bin>\n');
    return 2;
  }
  const fds = argv.map((f) => openSync(f, 'r'));
  try {
    const sizes = fds.map((fd) => fstatSync(fd).size) as [number, number];
    const r = compareReads((side, offset, into) => readSync(fds[side], into, 0, into.length, offset), sizes);
    console.log(JSON.stringify({ ...r, dataDiffers: r.dataDiffers.slice(0, 50), dataDiffersCount: r.dataDiffers.length }, null, 1));
    process.stderr.write(r.validated ? 'VALIDATED: no page holds different data in the two reads\n' : 'NOT VALIDATED: see sizes, bootMagic and dataDiffers\n');
    return r.validated ? 0 : 1;
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
