# SD card write test through the card bridge (RAM only)

`write_test.c` runs upstream's card bridge driver from justjake/x70view#4140
(`upstream/`, copied unchanged from x70view `main` 6c966d8) on a camera
running stock, through the usbloader stub, like `bridge-ram-test/`. No camera
had written to an SD card through that driver.

It writes one sector: the last one before the card's first partition, which no
file system uses. It reads the sector, writes a pattern, reads it back, writes
the original back and reads it back. A GPT card, or a card with no gap before
its first partition, is refused before any write.

- Build: `node tools/usbloader/bridge-write-test/build.ts` (the camera's
  GCC 4.6.4 and upstream's bootloader flags; writes `image.bin` and
  `package.json`, `build/` holds the objects).
- Run: `node tools/usbloader/cli.ts bridge-write --transport camera --yes-bridge-test`
  reads only (bridge start, MBR, target). Add `--yes-sd-write` to write.
  Power the camera off and on afterwards.
- `shim/` stands in for FatFs's header (only the block device struct) and
  `string.h`; `write_test.c` defines `memcpy`.
