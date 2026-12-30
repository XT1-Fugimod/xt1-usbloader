# xt1-usbloader: RAM-only x70view mods on a stock Fujifilm X-T1 5.52

This repository holds the USB loader we used to run x70view mods on a real X-T1 (firmware 5.52) and the NAND backup tool we ran before it. It contains no firmware, image, dump, photo or log. You build the image yourself from the x70view PRs and decode the stock references from the public update file.

Read the whole file once before you plug in the camera.

Port status, mod availability on the X-T1 and firmware facts: https://github.com/justjake/x70view/issues/3872
Building the image natively on Windows (no WSL): https://github.com/XT1-Fugimod/xt1-windows-build

## Contents

| Path | What |
|---|---|
| `nand-dump/dump-nand-full.js` | Full 128 MiB NAND backup, read only. Plain JavaScript on purpose: it is a script you paste into the console of the fujimod dev page. Its messages are in French. |
| `usbloader/cli.ts` | The loader (TypeScript, run directly by Node). Stages: `inspect`, `probe`, `upload`, `ping`, `init`, `hooks`, `unhook`, `verify`, `load`, `watch`, `journal`, and for the SD card bridge `bridge-facts`, `bridge-test`, `bridge-write`. |
| `usbloader/browser-relay.ts`, `relay.ts` | The camera transport: the dev page relays single packets between WebUSB and the CLI over loopback HTTP. All loader logic stays in the CLI. |
| `usbloader/bridge.ts`, `bridge-write.ts` | SD card bridge stages (x70view #4129/#4140): `bridge-facts` reads only; `bridge-test` (RAM only, `--yes-bridge-test`) restarts the bridge from RAM; `bridge-write` (also `--yes-sd-write`) writes one SD sector outside every partition, reads it back and restores it. Power the camera off and on afterwards. |
| `usbloader/bridge-ram-test/`, `bridge-write-test/` | The two RAM test images (built from unchanged x70view sources; `bridge-write-test/build.ts` rebuilds it reproducibly with GCC 4.6.4, set `XT1_TOOLCHAIN`). |
| `usbloader/restore-settings.ts` | Restores the camera's own settings after a factory reset. **The only tool here that can write to the NAND**, and only with `--yes-write-nand` (section 8). |
| `usbloader/nand-compare.ts` | Offline comparison of two NAND reads (step 0). |
| `usbloader/load-all.sh`, `watch.sh` (+ `.cmd` for Windows) | Launchers for `load` and `watch`. |
| `usbloader/test/` | Offline tests on synthetic data and a simulated camera. |

## 1. Scope

**RAM only.** The loader never writes to NAND or flash. One separate tool can, `restore-settings.ts` with `--yes-write-nand` (section 8). The loader writes:
- the image regions into DRAM: `0x01d40000` (size up to `0x188000`) and the spill region `0x3ff78000..0x3ffcf000`. **Check that the spill file ends below `0x3ffcf000`** (`0x3ff78000` + size of `region-3ff78000.bin`): a spill reaching `0x3ffeff62` made the camera drop USB during the upload (2026-12-15);
- a small stub, its parameter block and a signature word in scratch DRAM;
- `vtable[3]` at `0x0175cbc8`, for the duration of one Research(0x10) call, restored in a `finally` and read back;
- configuration RAM byte 247 (the debug flag that enables memory read/write), restored to its previous value on exit;
- the hook words (368 in our image), each checked to hold its stock `old` value before `new` is written.

**A battery pull returns the camera to stock.** The OFF/ON switch does NOT clear the RAM: after OFF/ON we still found 242 of the 368 hook words in place, a half-loaded state. Always pull the battery before a new load and to go back to stock.

**Settings (NVRAM).** The camera saves its own settings as usual, including settings you change while the mods are loaded. In an emulator test, loading the mods changed 0 NVRAM bytes; a session of use changed 21 bytes, all inside stock settings ranges, and the stock firmware then booted normally, with and without a card, over two cycles. The added films are never written into the stock 4-bit film field (PROVIA is left there). The `probe` stage saves the 4 KiB NVRAM image (`0x00c27d64`) as a snapshot, so you have a copy before your first load.

**What we validated, on one X-T1 body, firmware 5.52:**
- 2026-12-04 and 2026-12-11: two full NAND reads, compared page by page (step 0). Both later turned out wrong (block-edge and `0x0a` bugs, see step 0).
- 2026-12-29: three full NAND reads with the fixed `dump-nand-full.js`, in service mode, about 26 minutes each: no lost page, 0 pages different from the update file in pages 0 to 20,799, and the same 41,152 `0x0a` pages in all three. The reads differ only in the settings journals (see step 0).
- 2026-12-12: read-only probes in service and normal mode. The mod regions `0x1d40000..0x1ec8000` and `0x3ff78000..` stayed untouched (all `0xFF`) through MENU, Q, half-press, JPEG, RAW, playback with zoom and Wi-Fi transfer. The range `0x3ff0c000..0x3ff78000` changes on REC and half-press (firmware DMA), which is why the spill region starts at `0x3ff78000`.
- 2026-12-12: first warm load on the camera: upload with a byte-identical readback, `ping`, the three inits, then 368/368 hook words. The mods appear in MENU.
- 2026-12-13: the film sims, recipes (checked in the EXIF maker notes), grain, halation, color chrome, clarity, tone curve, tone steps, extended noise reduction, light leaks, film borders, date stamp, pixel mapping, framing guideline, focus bracketing, matte, RAW conversion, and controls (AE-L and Fn1 assignments) worked on real JPEGs, with no freeze.
- 2026-12-13/14: the `pr3463` read-only checks (step 1), stock and with the mods: same values.
- 2026-12-14: the image rebuilt on upstream `main`, the base of #3697–#3700: recipes, monochrome, Classic Chrome, date stamp, borders and matte, no freeze.
- 2026-12-15: a 26-mod image (the 17 above plus hide-films, monochromatic-color, card-films, raw-view, color-space, grain-texture, smooth-skin, disposable, language-font-guard) loaded and ran with no freeze, all nine working in use; grain size confirmed in the EXIF. A 35-mod image whose spill ran to `0x3ffeff62` lost USB during the upload: the spill now ends at `0x3ffcf000` (#3697).
- 2026-12-19: `probe --candidates`, read in full before and after a use cycle (cold boot, S1, JPEG, RAW+JPEG, burst, playback zoom, MENU, Q, 30 s movie, RAW conversion, panorama, Wi-Fi): `0x004d0000+0x30000`, `0x0193b000+0x5000` and `0x022fe000..0x023dd000` unchanged (all `0xFF`). A 33-mod image then ran with code in `0x022fe000..`. `bridge-facts` matched upstream's reference values and `bridge-test` started the SD card bridge from RAM.
- 2026-12-20: `bridge-write`: one SD sector (the last before the first partition) written through x70view #4140's driver, read back identical, restored, read back identical. No flash or NAND write.
- 2026-12-21: `0x00600000..0x00720000` (1.1 MiB) unchanged (all `0xFF`) across the same use cycle; `0x01d40000` without mods also all `0xFF` before and after.

## 2. Prerequisites

- **Node.js 23.6 or later** (we used 26.13). Node runs the `.ts` files directly; the loader has no runtime dependency. `npm install` in `usbloader/` is only needed for `npm run typecheck`.
- **bash**: any bash on Linux or macOS; on Windows, Git Bash (not WSL). The `.cmd` launchers call `%ProgramFiles%\Git\bin\bash.exe`.
- **A Chromium-based browser** (WebUSB).
- **The fujimod dev page**, from `justjake/fujimod`:

  ```sh
  cd <fujimod>/apps/web
  export FUJIMOD_JAVASCRIPT_PACKAGE=<fujimod>/bindings/javascript   # absolute path
  pnpm run dev                                                      # open the URL it prints
  ```

  Set the same `FUJIMOD_JAVASCRIPT_PACKAGE` in the shell where you run the loader. The relay then adds `/@fs/<that path>/dist/index.js` to the places it looks for the fujimod module. `nand-dump/dump-nand-full.js` has the same fallback as an empty `FUJIMOD_FS` constant at its top, which you can fill in.

**How the relay works.** Each CLI run (`load`, `watch`, `probe`…) starts a loopback server and prints one line:

```js
await import('http://127.0.0.1:8765/relay.mjs')
```

1. In the dev page, press **F5 first**. A module already imported is cached, so a second paste without a reload does nothing.
2. Open the console (F12), paste the line, press Enter.
3. The page opens the diagnostic session and runs the packets the CLI asks for: reads of 248 bytes or less, writes of 256 bytes or less, Research, and the debug byte. The CLI prints `camera page connected`.

One paste per CLI run. `load` does the whole load in that one connection. Keep no other tool or tab connected to the camera. If the page reports that it cannot **open service session**, close every tab of the page, unplug and replug the USB cable, then F5 and paste again. You do not need to restart the camera. Use `--port` if 8765 is taken.

**Local files.** Logs, snapshots and stock dumps stay out of git, under `xt1-private/` at the repository root by default:

| Variable / option | Default | Use |
|---|---|---|
| `--log-dir`, `USBLOADER_LOG_DIR` | `xt1-private/logs` | stage logs (JSON), `watch-<date>.jsonl`, `snapshots/<date>/` of `probe`, the stage journal |
| `--dump`, `USBLOADER_STOCK_BACKUP` | every `.bin` in `xt1-private/stock-backup` | optional RAM dumps of a running stock camera for `inspect` (`file@0xADDRESS`) |
| `USBLOADER_PRIVATE_DIR` | `xt1-private` | parent of the two defaults above |
| `--image`, `USBLOADER_IMAGE`, `IMG` (launchers) | none, required | the x70view image directory (step 2) |
| `--stock-units`, `USBLOADER_STOCK_UNITS` | none | the decoded firmware directory (step 2) |

## 3. Step 0: NAND backup (before anything else)

> [!WARNING]
> **Dumps made with `dump-nand-full.js` before 2026-12-26 are wrong** (found by porcherie, [justjake/x70view#3463](https://github.com/justjake/x70view/pull/3463#issuecomment-8026999474)). That version read across 64-page block edges and saved the `0x0a` pages as `0xFF`. Our two dumps from that time each had 2,975 wrong pages in the firmware area, in the same places, so comparing them caught nothing. The script in this repository has both fixes (#1). Make a new backup with it and throw the old ones away.

A brick is permanent on the X-T1. Take a full NAND backup and validate it before you run any code on the camera. The loader never writes flash, and neither should you (section 8 is the one exception).

1. Connect the camera in the diagnostic USB session the fujimod page uses. We ran the dump in service mode. Use a full battery.
2. Open the dev page, F5, F12, and paste the **whole** content of `nand-dump/dump-nand-full.js` into the console.
3. Choose the output file (`xt1-nand-128MiB.bin`). The script:
   - sets the debug byte;
   - uploads a small stub to `0x60100000`;
   - for each batch of up to 31 pages, never across a 64-page block edge, points `vtable[3]` at the stub, sends Research(0x10), restores `vtable[3]` at once, and reads the pages back from `0x41d40000` in packets of 248 bytes.

   `vtable[3]` and the debug byte are restored again in a `finally`. The script never calls a NAND write or erase routine.
4. It took about 26 minutes per read on our camera, in service mode, on one battery. If it freezes or stops, pull the battery, reconnect, paste again and choose the **same** file: it resumes from the last complete page.
5. At the end it reports `DUMP COMPLET` (complete) and downloads `nand-dump-summary.json`. Page 0 must start with `55 AA FF 00 67 45 23 01` (the `magic: "OK"` field). When a read returns a non-zero status (`0x0a` on this camera), the page is read again alone, with a marker in the buffer first, and its bytes are **kept** if the read filled the page: some of these pages hold real data. They are listed in `statusPages`. A page that is still not filled after a second try is lost: it is written as `0xFF`, listed in `badPages`, and the dump is reported incomplete (`ok: false`).

**Validate with a second, independent read.** Run the script again into a **new** file, ideally on another day, then compare:

```sh
node usbloader/nand-compare.ts xt1-nand-A.bin xt1-nand-B.bin
```

It classifies each 2048-byte page as identical, erased on one side, or data that differs. It reports `VALIDATED` (exit 0) when both files are 134,217,728 bytes, both carry the page-0 magic, and **no** page holds different data on both sides.

**Also compare pages 0 to 20,799 with the update file.** Two reads can be wrong in the same places, as ours were before the fix. Those pages must equal `FWUP0005.DAT[604:]` with every byte XOR `0xff`: 0 differences, in each read.

**The settings journals change between reads.** Now that the `0x0a` pages are kept, the settings journals are in the dump, and the camera writes to them each time it powers on. Two reads separated by a battery pull can therefore differ there, and `nand-compare.ts` then reports `NOT VALIDATED`. On our camera (2026-12-29), three reads in a row differed only in blocks 891 to 954: 3 pages between the first and second read, 6 between the second and third, 7 between the first and third. Some pages went from erased to data as the journal grew, and two pages changed at every power-on.

So, before you rely on a backup:
- every difference must be at page 20,864 or later, inside the settings journal blocks;
- a single difference in pages 0 to 20,863 means the read is wrong;
- when the journals differ, make a third read and check that only the same blocks move;
- the `statusPages` lists in the summaries should be identical.

The journal pages that move are not a fault of the read: they record what the camera last saved. If you ever restore, take them from the most recent read.

Keep both files and their SHA-256 off the camera, in two places.

## 4. Step 1: read-only checks (`watch --set pr3463`)

These are the #3463 checks: submit semaphores `0xb3`/`0xb4`, worker slots `0xb6cc30`, pending mode `0xc46a98`, MOVDC `0x16562ec`/`0x16562f0`, and display instances `0xc62fa8`/`0xc62f68`. They need no image: this watch set reads stock firmware words only. Nothing is written except the debug byte, which is restored.

1. Pull the battery, put it back, power on in **normal** mode on the shooting screen (REC). Set auto power-off to OFF. Rear LCD active.
2. Plug in USB, then run:

   ```sh
   node usbloader/cli.ts watch --set pr3463 --transport camera --interval 1000 --duration 60
   ```

3. F5 in the dev page, paste the line, Enter. One line per second. Ctrl-C stops cleanly.
4. During the 60 s:
   - leave the camera idle on the rear LCD for about 15 s;
   - switch VIEW MODE to the EVF (or use the eye sensor) for a few seconds, then back to the rear LCD;
   - half-press the shutter once or twice.

Expected stock output, idle on the rear LCD (from our stock run after a battery pull):

```
sem 0xb3:own1 avail=2/2 cfg=0,2,2,1 q-empty tbl-ok 0xb4:own1 avail=3/3 cfg=0,3,3,1 q-empty tbl-ok | slots 5a/c1,5b/c1,5c/c1,5d/c0,5e/c0 | ui=3 pend=0 sys=1 | movdc ec=4 f0=0x45970dc0 | lcd_init=1 lcd_irq=0x00000001 lcd=0 av=0 | IDLE-REC ok
```

- The semaphores, slots, `ui`, `pend` and `sys` stayed the same for all 59 samples.
- **EVF active:** `lcd_init=0 lcd_irq=0x00000000 lcd=1`. Instance 1 at `0xc62efc + 0x58` is the rear LCD, and instance 0 is the EVF.
- **Back on the rear LCD:** `lcd_init=1` again with a new non-zero `lcd_irq`, for example `0x0000042f`. The handle is an allocation counter that grows with every display switch, so only "non-zero" is meaningful.
- **Half-press and display switches:** `movdc ec` moves through 1, 8, 3, 2 and back to 4. `f0` stays `0x45970dc0`.
- Lines marked `not idle REC`, `Q-WAIT`, `UNBALANCED` or `TBL-DIFF` are worth a note; the first is expected during transitions.

The full samples go to `xt1-private/logs/watch-<date>.jsonl`.

Three more read-only sets, also stock firmware words only (no image needed, nothing written except the debug byte, which is restored; every packet 248 bytes or less, MMIO read 4 bytes at a time). None has run on a camera yet:

- `--set pr3463b`: the #3463 preconditions not covered above: the 17-word service callback table `0x175cbbc` (word 3 is `vtable[3]`), the output fields `0x175e214`/`0x175e218`, the bootstrap scratch `0x1edd880` (32 bytes), kernel roots, heap lock, channel ids, debug callbacks, heap break, the preview observer, the five worker TCBs and task configs (followed through the live task tables, pointers kept in DRAM), and a SHA-256 of `worker_apis` `0x8876d8` (0x5ec bytes). The other code regions are not read (no span pinned down).

  ```sh
  node usbloader/cli.ts watch --set pr3463b --transport camera --interval 1000 --duration 10
  ```

- `--set shutter`: GPIO port 0 and port 3 input words (`0xfff89014`, `0xfff890d4`), the lens mirror `0x400a00c0` and release readiness `0xb6df4c`/`0xb6df50`. Each line shows `IDLE`/`HALF`/`FULL` and S1, S2, AE-L, Fn1, PLAY, VIEW as `DOWN`/`up` (active low), so presses show up live.

  ```sh
  node usbloader/cli.ts watch --set shutter --transport camera --interval 100 --duration 60
  ```

- `--set raf3607`: after a shot, #3607's last RAF preview request: the pointer at `0x189799c + 0x28`, then 200 bytes at it (attempts, index, history above the index, width; 1920 = the RAF preview).

**Side effect:** opening the diagnostic USB class stops the orientation sensor until a full power-off. See section 7.

## 5. Step 2: build the 17-mod image

The image comes from the stacked x70view PRs:
- #3697 memory/runtime;
- #3698 menus, Q and Fn, on #3697;
- #3699 recipes, on #3698;
- #3700 imaging, also on #3698.

#3699 and #3700 touch disjoint files, so their union is the full image. In your x70view checkout:

```sh
git fetch origin pull/3699/head:xt1-552-recipes pull/3700/head:xt1-552-imaging
git switch -c xt1-552-union xt1-552-imaging
git merge --no-edit xt1-552-recipes
```

**Stock units.** `inspect` checks every hook's `old` word against the stock code. That code is decoded from the public update file `FWUP0005.DAT` 5.52 (42,599,472 bytes, SHA-256 `4cf56ba6abb4298a844422c016289228bb0acce0a2ae2c6755c05fffb38e92db`, the `source` of `firmware/xt1/5.52/firmware.json`). Decode it with the x70view registry:

```sh
git lfs pull --include='firmware/xt1/5.52/**'
python3 tools/firmware_registry.py unpack xt1-552     # writes .tools/firmware/xt1-552/
python3 tools/firmware_registry.py verify xt1-552
```

**Build** (17 mods; the region is the one we validated: the DRAM above the overlay area, below the firmware buffers at `0x1ed5800`):

```sh
python3 decomp/tools/mod.py build --target xt1-552 --region 0x1d40000:0x188000 \
  --mod film-sims --mod film-grain --mod halation --mod color-chrome --mod clarity \
  --mod tone-curve --mod tone-steps --mod noise-reduction --mod light-leaks \
  --mod film-borders --mod recipes --mod date-stamp --mod matte --mod pixel-map \
  --mod focus-bkt --mod framing-guideline --mod controls \
  --out <prefix>
```

`mod.py` prints the path of the completed image directory: `manifest.json`, `region-01d40000.bin`, `mods.elf` and the rest. We built on Windows with our own wrapper; on Linux or macOS use the usual x70view environment. The #3700 description states that the union build is byte-identical to the image we ran on the camera.

**Check before going further:**
- The build log must show no `phase violation` warning, and `manifest.json` must have `"phase_violations": []`. A "phase violation … free (overlays)" once meant `free` was linked to an overlay function that loops forever in REC, and every capture with effects froze. #3697 fixes it (`free` = `0xb6af34`).
- Run `inspect` (offline, no camera):

  ```sh
  node usbloader/cli.ts inspect --image <image dir> --stock-units <x70view>/.tools/firmware/xt1-552
  ```

  Every phase under `hooks.byPhase` must have `stockOk == total` (ours: startup 92/92, main 107/107, overlays 169/169; 368 in all), `hooks.failures` must be `[]`, and the last line must be `OK: log …` (exit 0). The warning `manifest live_safe=false (mode image)` is expected: the loader does the warm-load ordering itself. **Do not load an image that is not 100 % stockOk.**

The optional offline tests against your image: `USBLOADER_IMAGE=<image dir> USBLOADER_STOCK_UNITS=<x70view>/.tools/firmware/xt1-552 npm test` in `usbloader/`.

## 6. Step 3: load into RAM

**Recommended first: a read-only `probe` of the target ranges** on the freshly booted camera. It also saves the NVRAM image:

```sh
node usbloader/cli.ts probe --image <image dir> --transport camera
```

The image regions must read `untouched (all 0xFF)` or `untouched (all 0x00)`. Stop if one reads `MIXED CONTENT`: the firmware may be using that range. Snapshots go to `xt1-private/logs/snapshots/<date>/`. After some use, a later `probe … --previous <that dir>` shows what changed.

**Load:**

1. **Pull the battery** (OFF/ON is not enough), put it back.
2. **Insert the SD card BEFORE loading.** Recipes and focus bracketing need it at load time: without a card, a focus bracketing series stopped after one frame. Recipes are read from the card's `FUJIMOD` folder, in the x70view recipes format.
3. Power on in normal mode, on the shooting screen. Auto power-off OFF.
4. Plug in USB, then run:

   ```sh
   IMG=<image dir> bash usbloader/load-all.sh
   # or: bash usbloader/load-all.sh --image <image dir>; on Windows: usbloader\load-all.cmd --image <dir>
   ```

5. F5 in the dev page, paste the line once. Wait for `LOAD DONE`, about 5 minutes (about 7,000 packets written and 7,600 read). Unplug USB and use the camera.

**Stage order, enforced by the tool:**

1. `upload`: writes the regions, reads everything back and compares the hashes. No execution.
2. `ping`: runs the stub with no operation. This proves the execution path.
3. `init` with `settings`, `screenon`, `background`: runs the image's boot inits through the stub. No hook is installed yet.
4. `hooks` with `startup`, `main`, `overlays`:
   - every word is checked to hold `old`, then `new` is written and read back, then the cache is synced;
   - if any word holds neither `old` nor `new`, nothing is written.

**Why inits before hooks:** on a warm load the stock firmware is already running, so a hooked word goes live at once. Some hooked words point at tables that only the inits build. For example, `ui_setting_code_tables[5]` points at the Q/Fn code table, which only the `background` init fills. With hooks first, the camera crashed on the first Q press in our emulator rehearsal. The tool refuses `hooks` until the three inits have run.

**Every stub run**:
- checks that `vtable[3]` holds the stock `0x010e95b4`;
- points it at the stub and sends Research(0x10);
- restores it in a `finally`, then reads it back. A run whose readback is not stock is reported as an error.

The tool refuses to call the NAND read routine. Reads are 248 bytes or less (hardware limit). The bulk memory path is not used: it does not work on this body.

After the load, `watch` with `IMG` set (`--set short`, `full`, `matte`, `focus`, `controls`, `stack` for focus stacking, or `raf3607` after a RAW+JPEG shot) monitors the mods read-only.

## 7. Freeze, or anything odd

**Pull the battery.** Nothing persistent was written, so the camera comes back stock. Note the last line the CLI printed. Do not rely on OFF/ON: it keeps the RAM.

Known, stock behaviour, not caused by the mods:
- **Orientation sensor.** Opening the diagnostic USB class (the object whose `vtable[3]` we use) sends message `0x3701`, which stops the orientation sensor. Closing the class does not send the restart message `0x3700`. EVF auto-rotation therefore stays frozen until a full power-off, even after you unplug. We saw it with stock firmware too.
- **Effect processing** takes 5–10 s with many effects (LED on). Before the effect arena moved to the libc heap (in #3697), switching to playback or the EVF during that time froze the camera. That is fixed in the current image. Waiting for the LED is still the safest.

## 8. Restore settings after a factory reset

The OFF switch in service mode can reset the camera to factory settings. The camera saves its settings as a journal of small records, so the ones from before the reset are often still there. `usbloader/restore-settings.ts` finds them and lets the camera save them again.

> [!WARNING]
> **With `--yes-write-nand` this writes to the NAND**, through the camera's own save routines. It has worked once, on one camera (2026-12-24, [x70view#3463](https://github.com/justjake/x70view/pull/3463#issuecomment-8029211046)). That run used an earlier version of this tool, in a browser page. This command-line version has only run against a simulated camera. Make and validate a full NAND backup first (step 0).

**Don't wait.** The main journal keeps only the last 31 to 62 records, and normal use adds new ones.

1. Pull the battery, put it back, and start **service mode**, as for the NAND backup. Always start from a battery pull: the tool places its programs in the same scratch memory as the loader and the dump script.
2. List the records. This only reads the storage:

   ```sh
   node usbloader/restore-settings.ts list
   ```

   Paste the printed line in the dev page, as in section 2. A factory reset is a big step in both journals, and after it C1 to C7 are all the same. On our camera it changed 70 bytes of the main settings. Normal use changed up to 40 at a time, so look for the biggest step. If you are not sure which record is the right one, stop there. Note the last record **before** the reset, for each journal:

   ```
   C1 to C7 (restore with --custom <record>)
         4    5 bytes changed
         5   42 bytes changed  C1 to C7 all the same, as after a reset  <- now
   ```

3. Check, still without saving anything. `--custom` and `--main` also work alone. F5 in the dev page before each new paste:

   ```sh
   node usbloader/restore-settings.ts restore --custom 4 --main 3844
   ```

4. Restore, with a full battery and the cable left alone:

   ```sh
   node usbloader/restore-settings.ts restore --custom 4 --main 3844 --yes-write-nand
   ```

5. **Pull the battery.** Don't use the OFF switch in service mode. Then start the camera normally and check your settings.

**What it does.** Every run first checks the firmware code it calls, then copies the journal blocks it finds to `xt1-private/logs/settings-<date>/`. Before a save it checks the free space, and that the camera would save exactly the chosen record. After each save it reads those blocks back and compares every byte. It stops at the first surprise and never repeats a save.

**Good to know**
- The main settings include the file numbering, which goes back to its old value. The clock is not restored.
- If the tool says a save is **not certain**, wait one minute, pull the battery, and don't run it again. Open an issue with the log. The backup files hold your settings, so don't attach those.
- If an append fails, the firmware tries the next journal block and can erase it. The backup is a raw copy of the blocks. This tool can't restore from it.
- The tool refuses when the current journal block is full, because the next save would erase the older one. It then says whether the record you chose would survive. The main journal has 31 records per block, seen on a camera. For C1 to C7 the limit of 127 comes from reading the firmware, not from a camera.

## 9. Known limits

- **RAM only, so not persistent.** Reload after every battery pull (about 5 minutes). After OFF/ON, the RAM holds a partial state: pull the battery.
- Validated on **one** X-T1 body, firmware 5.52. The loader refuses images built for another firmware.
- **Not tested with the mods:** HDMI, movie recording, sleep and wake. Focus stacking: the manual path (FOCUS BKT, then RESIZE) produced aligned full-size stacks on our camera on 2026-12-20; the automatic chain after the bracket does not run yet.
- **Fn FILM SIMULATION** stepping through all 21 films (#3698): validated on our camera with the rebased build. A JPEG taken on the first added film records FilmMode `0xf100`.
- **Transport speed.** Transfers are single packets (≤ 248 bytes read, ≤ 256 written), through a browser page. `upload` alone is about 7,000 writes.
- **Emulator coverage.** The fujimod emulator has no USB path. Our warm-load rehearsal used a private emulator harness that is not included here. The offline tests (`npm test`) use a simulated camera.
- **Tests.** `npm test` runs 100 tests: 3 are skipped unless you set `USBLOADER_IMAGE` and `USBLOADER_STOCK_UNITS`, or have `clang` and `llvm-objcopy` (or `LLVM_BIN`) for the stub-encoding check. `npm run typecheck` runs `tsc` (install with `npm install` first).

## License

MIT, see [LICENSE](LICENSE). Use at your own risk: a brick is permanent on the X-T1, so take and validate the NAND backup first.
