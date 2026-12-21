// X-T1 5.52 transport facts, all hardware-proven on our X-T1 (code execution
// through vtable[3] + Research(0x10), the debug byte 247, and the NAND dump in
// nand-dump/dump-nand-full.js). Host-tool data only: none of this goes into
// emulated peripheral code.

export const XT1 = {
  firmwareSha256: '4cf56ba6abb4298a844422c016289228bb0acce0a2ae2c6755c05fffb38e92db',
  /** vtable[3], read by the diagnostic dispatcher as data, called by Research(0x10). */
  vtableSlot: 0x0175cbc8,
  /** Stock pointer held by vtable[3]. */
  stockFn: 0x010e95b4,
  researchCommand: 0x00450006,
  researchTag: 0x10,
  /** Free DRAM scratch (uncached alias), checked all-0xFF by diag-scratch-region.js. */
  stubAddress: 0x60100000,
  paramAddress: 0x60200000,
  signatureAddress: 0x60300000,
  signatureValue: 0xdeadbeef,
  /** Configuration RAM byte that unlocks 0x200001 memory commands. */
  debugOffset: 247,
  configPageBytes: 256,
  /** readSinglePacket: at most 248 useful bytes (hardware limit, CLAUDE.md). */
  maxRead: 248,
  /** writeSinglePacket chunk used by every proven tool. */
  maxWrite: 256,
  /** Scratch sizes this tool allows itself. */
  stubCapacity: 0x1000,
  paramCapacity: 0x4000,
  /** DRAM is aliased uncached at +0x40000000 (mods.elf spill ranges use it). */
  uncachedAlias: 0x40000000,
  /** High spill window proven on the camera: a spill reaching 0x3ffeff62 dropped USB (2026-12-15). */
  spillStart: 0x3ff78000,
  spillEnd: 0x3ffcf000,
  /** Every RAM range an image may write, each proven on the camera. Add a range
   *  only after `probe --candidates` shows it unchanged through a full use cycle
   *  (see RAM_CANDIDATES in stages.ts). */
  provenRam: [
    { name: 'main', address: 0x01d40000, size: 0x188000 },
    { name: 'spare-high', address: 0x3ff78000, size: 0x3ffcf000 - 0x3ff78000 },
    // 2026-12-19: unchanged byte for byte after S1, JPEG, RAW+JPEG, burst, playback+zoom,
    // MENU/Q, 30 s movie, in-camera RAW conversion, panorama, Wi-Fi (probe --candidates).
    { name: 'located-0', address: 0x004d0000, size: 0x30000 },
    { name: 'pre-text', address: 0x022fe000, size: 0x023dd000 - 0x022fe000 },
  ],
  /** NAND routines: never a CALL target (CLAUDE.md, xt1-nand-read-transfer). */
  forbiddenCalls: [0x008f6034, 0x008f5a14],
} as const;

export const toUncached = (address: number): number => (address | XT1.uncachedAlias) >>> 0;
