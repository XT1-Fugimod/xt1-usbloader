// Builds the SD card write test (write_test.c) with upstream's card bridge
// driver, the way upstream's tools/bringup/card_bridge_ram_test_build.py
// builds its RAM test: the bootloader's compiler and flags, linked at two
// addresses, the words that differ are the relocations.
//
//   node tools/usbloader/bridge-write-test/build.ts [--toolchain DIR]
//
// Writes image.bin and package.json next to this file.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const UPSTREAM = join(HERE, 'upstream');
const SHIM = join(HERE, 'shim');
const OUT = join(HERE, 'build');

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const TOOLCHAIN = arg('--toolchain') ?? process.env.XT1_TOOLCHAIN ?? 'camera-native-toolchain';
const CC = join(TOOLCHAIN, 'gcc-4.6.4/bin/arm-linux-gnueabi-gcc.exe');
const BIN = join(TOOLCHAIN, 'binutils/bin');
const LD = join(BIN, 'arm-linux-gnueabi-ld.exe');
const OBJCOPY = join(BIN, 'arm-linux-gnueabi-objcopy.exe');
const NM = join(BIN, 'arm-linux-gnueabi-nm.exe');

/** Upstream's bootloader flags (card_bridge_ram_test_build.FLAGS). */
const FLAGS = ['-std=gnu99', '-mcpu=cortex-r4', '-mfloat-abi=soft', '-Os', '-ffreestanding', '-fno-builtin', '-fno-common',
  '-fno-stack-protector', '-fno-unwind-tables', '-fno-asynchronous-unwind-tables', '-mlong-calls'];
const STOCK_CLOCK = ['-DFM_CardBridge_delayMicroseconds=ram_test_delay_us'];
const SOURCES: [string, string, string[]][] = [
  [join(UPSTREAM, 'entry.S'), '-marm', []],
  [join(HERE, 'write_test.c'), '-mthumb', []],
  [join(UPSTREAM, 'card_bridge.c'), '-mthumb', STOCK_CLOCK],
  [join(UPSTREAM, 'card_bridge_volume.c'), '-mthumb', []],
  [join(UPSTREAM, 'card_bridge_platform.c'), '-mthumb', STOCK_CLOCK],
];
const BASES = [0x00100000, 0x00212340] as const;
/** X-T1 5.52 catalog words (upstream sd_boot_v2_card_bridge_catalog.words('xt1-552')):
 * host, presence, mask, inserted, gpio, clocks, timers, nand, dram_bus,
 * program block, offset, source bytes, skip, bytes. */
const CATALOG = [0x9fec0000, 0xfff893d4, 2, 0, 0xfff89000, 0xfff88000, 0xfff91000, 0xfff52000, 0x40000000,
  24, 0xc000, 0x8000, 19284, 0x6200];
const BOOTSTRAP = 32;

mkdirSync(OUT, { recursive: true });
const objects = SOURCES.map(([src, mode, extra]) => {
  const o = join(OUT, src.replace(/^.*[\\/]/, '').replace(/\.[cS]$/, '.o'));
  execFileSync(CC, [...FLAGS, mode, '-I', UPSTREAM, '-I', SHIM, ...extra, '-c', src, '-o', o], { stdio: 'inherit' });
  return o;
});

function link(base: number): { image: Buffer; symbols: Map<string, number> } {
  const script = join(OUT, `write-test-${base.toString(16)}.ld`);
  writeFileSync(script, `ENTRY(ram_test_entry)
SECTIONS {
 . = ${'0x' + base.toString(16)};
 .image : {
  KEEP(*(.start)) *(.text .text.*) *(.rodata .rodata.*) *(.data .data.*)
  . = ALIGN(4); card_bridge_catalog = .; ${CATALOG.map(() => 'LONG(0);').join(' ')}
  __write_test_bss = .; *(.bss .bss.*) . = ALIGN(4);
 }
 /DISCARD/ : { *(.comment) *(.note*) *(.ARM.attributes) *(.ARM.exidx*) *(.ARM.extab*) }
}
`);
  const elf = join(OUT, `write-test-${base.toString(16)}.elf`);
  execFileSync(LD, ['--no-undefined', '-T', script, ...objects, '-o', elf], { stdio: 'inherit' });
  const sections = execFileSync(join(BIN, 'arm-linux-gnueabi-readelf.exe'), ['-S', '-W', elf], { encoding: 'utf8' });
  const loaded = [...sections.matchAll(/\]\s+(\S+)\s+\S+\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]+)\s+\S+\s+(\S*A\S*)\s/g)]
    .filter((m) => parseInt(m[2], 16) > 0).map((m) => m[1]);
  if (loaded.join() !== '.image') throw new Error(`unexpected loaded sections: ${loaded.join(', ')}`);
  const bin = join(OUT, `write-test-${base.toString(16)}.bin`);
  execFileSync(OBJCOPY, ['-O', 'binary', '-j', '.image', elf, bin]);
  const symbols = new Map<string, number>();
  for (const line of execFileSync(NM, [elf], { encoding: 'utf8' }).split(/\r?\n/)) {
    const m = /^([0-9a-f]{8}) \S (\S+)$/.exec(line);
    if (m) symbols.set(m[2], parseInt(m[1], 16) - base);
  }
  return { image: readFileSync(bin), symbols };
}

const [a, b] = BASES.map(link);
if (a.image.length !== b.image.length || a.image.length % 4) throw new Error('the two links differ in size');
const delta = BASES[1] - BASES[0];
const relocations: number[] = [];
const image = Buffer.from(a.image);
for (let o = 0; o < image.length; o += 4) {
  const x = a.image.readUInt32LE(o);
  const y = b.image.readUInt32LE(o);
  if (x === y) continue;
  if (((y - x) >>> 0) !== delta) throw new Error(`word ${o.toString(16)} is not a plain address`);
  relocations.push(o);
  image.writeUInt32LE((x - BASES[0]) >>> 0, o);
}
const at = a.symbols.get('card_bridge_catalog');
if (at === undefined) throw new Error('no card_bridge_catalog');
CATALOG.forEach((w, i) => image.writeUInt32LE(w >>> 0, at + 4 * i));
if (a.symbols.get('ram_test_call') !== 0 || a.symbols.get('ram_test_entry') !== BOOTSTRAP) throw new Error('the entry points moved');
if (relocations.some((o) => o < BOOTSTRAP)) throw new Error('the bootstrap holds an address');
const bss = a.symbols.get('__write_test_bss');
if (bss === undefined || bss > image.length) throw new Error('no .bss marker');

const sha256 = createHash('sha256').update(image).digest('hex');
writeFileSync(join(HERE, 'image.bin'), image);
const pkg = {
  schema: 1, firmware_id: 'xt1-552', image: 'image.bin', bytes: image.length, sha256,
  entry: BOOTSTRAP, bootstrap_bytes: BOOTSTRAP, relocations,
  // .bss: the test's own variables, which change when it runs.
  mutable: { offset: bss, bytes: image.length - bss },
};
writeFileSync(join(HERE, 'package.json'), JSON.stringify(pkg, null, 1) + '\n');
console.log(`${image.length} bytes, ${relocations.length} relocations, sha256 ${sha256}, catalog at 0x${at.toString(16)}`);
