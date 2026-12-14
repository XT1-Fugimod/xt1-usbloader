/**
 * dump-nand-full.js: full 128 MiB NAND backup of a Fujifilm X-T1 5.52, READ ONLY.
 * Plain JavaScript on purpose: paste it whole into the console of the fujimod dev
 * page (F12), camera connected over USB in the diagnostic session. Messages are in
 * French; see the README of this repository (step 0) for the procedure.
 * Optional: set FUJIMOD_FS below to '/@fs/<absolute path to fujimod>/bindings/javascript/dist/index.js'
 * if the page cannot find the fujimod module on its own.
 * Measured on our camera: about 86 minutes for the whole 128 MiB.
 *
 * dump-nand-full.js — Dumper NAND complet 128 MiB, résumable, streaming fichier.
 *
 * Flux prouvé HW (service mode, USB) :
 *   debug flag 247→1 → stub ARM paramétré en DRAM → hook vtable[3] →
 *   Research(0x10) → restore → relecture 248 o/paquet → fichier disque.
 *
 * Résumable : si le fichier choisi contient déjà des données (taille multiple
 * de PAGE_BYTES), la reprise démarre automatiquement à l'offset existant.
 * En cas d'erreur ou freeze (power-cycle la caméra), relance le script et
 * choisis le MÊME fichier → il reprend là où il s'est arrêté.
 *
 * Débit estimé : ~15-20 min pour 128 MiB (248 o/paquet USB, 31 pages/appel NAND).
 *
 * AUCUNE écriture NAND. RAM volatile uniquement. Lecture seule sur la flash.
 * Si ça gèle : note la dernière ligne, POWER-CYCLE, relance, choisis le même
 * fichier → reprise automatique.
 */

// ── CONSTANTES (toutes prouvées HW) ──
const STUB_ADDR    = 0x60100000;
const PARAM_ADDR   = 0x60200000;   // +0 = page_start, +4 = page_count (lu par le stub)
const SIG_ADDR     = 0x60300000;   // +0 = SIG_VALUE, +4 = valeur de retour
const SIG_VALUE    = 0xDEADBEEF;
const VTABLE_SLOT3 = 0x0175CBC8;
const ORIG_FN      = 0x010E95B4;
const RESEARCH_CMD = 0x00450006;
const RESEARCH_TAG = 0x10;
const MAX_WRITE    = 256;
const READ_CHUNK   = 248;          // max readSinglePacket (mesuré HW, au-delà = erreur)
const DEBUG_OFFSET = 247, CONFIG_PAGE_BYTES = 256;

const NAND_WRAPPER = 0x008F6034;
const DST          = 0x41D40000;   // buffer DMA firmware (alias non-caché phys 0x01D40000)
const PAGE_BYTES   = 2048;
const PAGES_PER_BATCH = 31;        // validé HW (ret=0, 16/31 pages avec données dans bloc 0)
const TOTAL_PAGES  = 65536;        // 128 MiB / 2048
const TOTAL_BYTES  = TOTAL_PAGES * PAGE_BYTES; // 134217728
const TIMEOUT      = 0x2710;       // borne d'attente DMA (10000 ticks, prouvé suffisant)
const MAGIC        = [0x55, 0xAA, 0xFF, 0x00, 0x67, 0x45, 0x23, 0x01];
const FUJIMOD_FS   = '';           // optional Vite /@fs/ URL of fujimod's dist/index.js (see header)

// ── ASSEMBLEUR ARM A32 ──
function movw(rd, imm16) {
  imm16 &= 0xFFFF;
  return (0xE3000000 | (((imm16 >>> 12) & 0xF) << 16) | (rd << 12) | (imm16 & 0xFFF)) >>> 0;
}
function movt(rd, imm16) {
  imm16 &= 0xFFFF;
  return (0xE3400000 | (((imm16 >>> 12) & 0xF) << 16) | (rd << 12) | (imm16 & 0xFFF)) >>> 0;
}

function buildStub() {
  const insns = [];
  const ld = (rd, val) => { insns.push(movw(rd, val & 0xFFFF)); insns.push(movt(rd, (val >>> 16) & 0xFFFF)); };

  insns.push(0xE92D41F0);          // PUSH {r4,r5,r6,r7,r8,lr}
  // lire page_start et page_count depuis le bloc de paramètres en DRAM
  ld(4, PARAM_ADDR);               // r4 = &params
  insns.push(0xE5940000);          // LDR r0, [r4, #0]   ; page_start
  insns.push(0xE5941004);          // LDR r1, [r4, #4]   ; page_count
  ld(2, DST);                      // r2 = destination DMA
  insns.push(0xE3A03000);          // MOV r3, #0         ; mode/correction = 0
  insns.push(0xE24DD008);          // SUB sp, sp, #8     ; place pour 2 args pile
  insns.push(0xE3A04001);          // MOV r4, #1         ; arg4 = wait-DMA (TOUJOURS 1)
  insns.push(0xE58D4000);          // STR r4, [sp, #0]
  insns.push(movw(4, TIMEOUT & 0xFFFF)); // MOVW r4, timeout
  if (TIMEOUT > 0xFFFF) insns.push(movt(4, (TIMEOUT >>> 16) & 0xFFFF));
  insns.push(0xE58D4004);          // STR r4, [sp, #4]   ; arg5 = timeout
  ld(5, NAND_WRAPPER);             // r5 = 0x8F6034
  insns.push(0xE12FFF35);          // BLX r5             ; appel (ARM, bit0=0)
  insns.push(0xE28DD008);          // ADD sp, sp, #8
  ld(6, SIG_ADDR);
  ld(7, SIG_VALUE);
  insns.push(0xE5867000);          // STR r7, [r6]       ; *SIG_ADDR = SIG_VALUE
  insns.push(0xE5860004);          // STR r0, [r6, #4]   ; *(SIG_ADDR+4) = ret
  insns.push(0xE3A00000);          // MOV r0, #0
  insns.push(0xE8BD81F0);          // POP {r4,r5,r6,r7,r8,pc}

  const buf = new Uint8Array(insns.length * 4);
  const view = new DataView(buf.buffer);
  insns.forEach((w, i) => view.setUint32(i * 4, w >>> 0, true));
  return buf;
}

// ── HELPERS ──
const hex = n => '0x' + (n >>> 0).toString(16).padStart(8, '0');
const log = (...a) => console.log('%c[nand-dump]', 'color:#1565C0;font-weight:bold', ...a);
const warn = (...a) => console.warn('%c[nand-dump]', 'color:#FF9800;font-weight:bold', ...a);
const err = (...a) => console.error('%c[nand-dump]', 'color:#f44336;font-weight:bold', ...a);

(async function main() {
  const summary = {
    ok: false, resumePage: 0, pagesWritten: 0, totalPages: TOTAL_PAGES,
    fileBytes: 0, errors: [], retries: 0, magic: null, durationMin: 0
  };
  // ── 0. Fichier de sortie (File System Access API) ──
  log('Choisis le fichier de sortie (ou un dump partiel existant pour reprendre)...');
  const fileHandle = await window.showSaveFilePicker({
    suggestedName: 'xt1-nand-128MiB.bin',
    types: [{ description: 'NAND dump', accept: { 'application/octet-stream': ['.bin'] } }]
  });
  const existingFile = await fileHandle.getFile();
  const existingSize = existingFile.size;
  let resumePage = 0;
  if (existingSize > 0 && existingSize % PAGE_BYTES === 0 && existingSize < TOTAL_BYTES) {
    resumePage = existingSize / PAGE_BYTES;
    summary.resumePage = resumePage;
    log(`Fichier existant : ${existingSize} o = ${resumePage} pages. REPRISE à la page ${resumePage}.`);
  } else if (existingSize >= TOTAL_BYTES) {
    log(`Fichier = ${existingSize} o ≥ ${TOTAL_BYTES} — dump déjà complet. STOP.`);
    return;
  } else if (existingSize > 0) {
    warn(`Fichier existant ${existingSize} o non aligné sur ${PAGE_BYTES} — reprise depuis 0.`);
  }
  const keepData = resumePage > 0;
  const writable = await fileHandle.createWritable({ keepExistingData: keepData });
  if (keepData) await writable.seek(resumePage * PAGE_BYTES);

  // ── 1. Connexion caméra ──
  const stub = buildStub();
  log(`stub paramétré : ${stub.length} o`);

  let mod;
  try { mod = await import('fujimod'); } catch (_) {}
  if (!mod?.usb) {
    for (const e of performance.getEntriesByType('resource')
      .filter(e => e.name.includes('fujimod') && e.name.endsWith('.js'))
      .filter(e => !e.name.includes('emulator') && !e.name.includes('simulation'))) {
      try { const m = await import(e.name); if (m.usb) { mod = m; break; } } catch (_) {}
    }
  }
  if (!mod?.usb) {
    const paths = [
      FUJIMOD_FS,
      '/node_modules/.vite/deps/fujimod.js', '/@id/fujimod',
    ].filter(Boolean);
    for (const p of paths) {
      try { const m = await import(new URL(p, location.origin).href); if (m.usb) { mod = m; break; } } catch (_) {}
    }
  }
  if (!mod?.usb) throw new Error('Cannot load fujimod');
  if (typeof mod.initialize === 'function') await mod.initialize();
  else if (typeof mod.default === 'function') await mod.default();
  const usb = mod.usb;

  log('Connexion caméra...');
  let device;
  const devices = await usb.discover(usb.DeviceFilter.Diagnostic);
  device = devices.length > 0 ? devices[0] : await usb.requestDevice(usb.DeviceFilter.Diagnostic);
  if (!device) throw new Error('No camera');
  await device.open();
  const interfaces = await device.interfaces();
  const limits = new usb.FirmwareLimits(16384, 16384, 256, 4096);
  const options = new usb.TransferOptions(5000, 65536);
  const session = await device.acquireSession(interfaces[0], limits, options, 'nand-dump');
  options.free(); limits.free();

  async function read32(addr) {
    const d = await session.readSinglePacket(addr, 4);
    return new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(0, true);
  }
  async function write32(addr, value) {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, value >>> 0, true);
    await session.writeSinglePacket(addr, buf);
  }
  async function writeChunked(baseAddr, data) {
    for (let i = 0; i < data.length; i += MAX_WRITE) {
      await session.writeSinglePacket(baseAddr + i, data.slice(i, Math.min(i + MAX_WRITE, data.length)));
    }
  }

  let debugFlagBefore = null;
  let hookAddr = VTABLE_SLOT3, origValue = null;
  const startTime = performance.now();
  let pagesWritten = 0;

  try {
    // ── 2. debug flag ──
    const dp = Math.floor(DEBUG_OFFSET / CONFIG_PAGE_BYTES), doff = DEBUG_OFFSET % CONFIG_PAGE_BYTES;
    const dbg = await session.readConfiguration(usb.ConfigurationView.Ram, dp, doff, 1);
    debugFlagBefore = dbg[0];
    if (debugFlagBefore === 0) {
      await session.writeConfiguration(usb.ConfigurationView.Ram, dp, doff, new Uint8Array([1]));
      const v = await session.readConfiguration(usb.ConfigurationView.Ram, dp, doff, 1);
      if (v[0] !== 1) throw new Error('debug flag non activé');
    }
    log(`debug flag = 1`);

    // ── 3. upload stub (une seule fois) ──
    await writeChunked(STUB_ADDR, stub);
    log(`stub → ${hex(STUB_ADDR)}`);

    // ── 4. localiser vtable[3] ──
    origValue = await read32(hookAddr);
    if (origValue !== ORIG_FN) {
      let found = false;
      for (const alt of [0x0175CEB8, 0x0166F448, 0x0175CBD4]) {
        try {
          const v = await read32(alt);
          if (v === ORIG_FN) { hookAddr = alt; origValue = v; found = true; break; }
        } catch (_) {}
      }
      if (!found) throw new Error(`vtable[3] stock introuvable (lu ${hex(origValue)})`);
    }
    log(`vtable[3] @${hex(hookAddr)} OK`);

    // ── 5. boucle de dump ──
    const researchCode = new usb.research.CommandCode(RESEARCH_CMD);
    const researchBody = new Uint8Array(16);
    new DataView(researchBody.buffer).setUint32(0, RESEARCH_TAG, true);

    const totalBatches = Math.ceil((TOTAL_PAGES - resumePage) / PAGES_PER_BATCH);
    let batchNum = 0;
    let retries = 0;
    const MAX_RETRIES = 3;

    for (let page = resumePage; page < TOTAL_PAGES; ) {
      const count = Math.min(PAGES_PER_BATCH, TOTAL_PAGES - page);
      const batchBytes = count * PAGE_BYTES;

      // écrire les paramètres du batch
      await write32(PARAM_ADDR, page);
      await write32(PARAM_ADDR + 4, count);
      await write32(SIG_ADDR, 0);

      // hook → trigger → restore
      await write32(hookAddr, STUB_ADDR);
      const request = new usb.research.Request(researchCode, researchBody, 64);
      const reply = await session.researchCommand(request);
      await write32(hookAddr, origValue);

      // vérif signature + retour
      const sig = await read32(SIG_ADDR);
      const ret = await read32(SIG_ADDR + 4);

      if (sig !== SIG_VALUE) {
        retries++;
        const eMsg = `batch${batchNum} p${page} sig=${hex(sig)} ret=${hex(ret)} (stub non exécuté)`;
        summary.errors.push(eMsg);
        summary.retries++;
        warn(`${eMsg} — retry ${retries}/${MAX_RETRIES}`);
        if (retries >= MAX_RETRIES) {
          err(`ABANDON après ${MAX_RETRIES} échecs à la page ${page}. Dump partiel sauvegardé.`);
          break;
        }
        continue;
      }

      if (ret !== 0 && count > 1) {
        // erreur NAND (0xA=STATUS, 0x4=TIMEOUT, 0x15=OP) sur un batch multi-pages
        // → fallback page-par-page pour localiser les pages mortes
        warn(`batch ${batchNum} p${page} ret=${hex(ret)} — fallback page-par-page...`);
        for (let p = page; p < page + count; p++) {
          await write32(PARAM_ADDR, p);
          await write32(PARAM_ADDR + 4, 1);
          await write32(SIG_ADDR, 0);
          await write32(hookAddr, STUB_ADDR);
          const req1 = new usb.research.Request(researchCode, researchBody, 64);
          await session.researchCommand(req1);
          await write32(hookAddr, origValue);
          const s1 = await read32(SIG_ADDR);
          const r1 = await read32(SIG_ADDR + 4);
          const pgBuf = new Uint8Array(PAGE_BYTES);
          if (s1 === SIG_VALUE && r1 === 0) {
            for (let off = 0; off < PAGE_BYTES; off += READ_CHUNK) {
              const n = Math.min(READ_CHUNK, PAGE_BYTES - off);
              const d = await session.readSinglePacket(DST + off, n);
              pgBuf.set(new Uint8Array(d.buffer, d.byteOffset, d.byteLength), off);
            }
          } else {
            pgBuf.fill(0xFF);
            const blk = Math.floor(p / 64);
            const eMsg = `BAD p${p} blk${blk} ret=${hex(r1)}`;
            summary.errors.push(eMsg);
            if (!summary.badPages) summary.badPages = [];
            summary.badPages.push(p);
            warn(`  ${eMsg} — rempli 0xFF`);
          }
          await writable.write(pgBuf);
        }
        pagesWritten += count;
        page += count;
        batchNum++;
        retries = 0;
        continue;
      }

      if (ret !== 0) {
        // count=1 et erreur → page morte isolée, remplir 0xFF
        const pgBuf = new Uint8Array(PAGE_BYTES);
        pgBuf.fill(0xFF);
        const blk = Math.floor(page / 64);
        const eMsg = `BAD p${page} blk${blk} ret=${hex(ret)}`;
        summary.errors.push(eMsg);
        if (!summary.badPages) summary.badPages = [];
        summary.badPages.push(page);
        warn(`${eMsg} — rempli 0xFF`);
        await writable.write(pgBuf);
        pagesWritten += 1;
        page += 1;
        batchNum++;
        retries = 0;
        continue;
      }
      retries = 0;

      // relecture du batch en paquets de 248 o
      const batch = new Uint8Array(batchBytes);
      for (let off = 0; off < batchBytes; off += READ_CHUNK) {
        const n = Math.min(READ_CHUNK, batchBytes - off);
        const d = await session.readSinglePacket(DST + off, n);
        batch.set(new Uint8Array(d.buffer, d.byteOffset, d.byteLength), off);
      }

      // écriture fichier (streaming, pas de buffer 128 MiB en RAM)
      await writable.write(batch);
      page += count;
      pagesWritten += count;
      batchNum++;

      // progress (toutes les 10 batches ≈ 310 pages ≈ 620 Ko)
      if (batchNum % 10 === 0 || page >= TOTAL_PAGES) {
        const elapsed = (performance.now() - startTime) / 1000;
        const rate = pagesWritten / elapsed;
        const remaining = TOTAL_PAGES - page;
        const eta = rate > 0 ? remaining / rate : Infinity;
        const pct = ((page / TOTAL_PAGES) * 100).toFixed(1);
        const mb = ((page * PAGE_BYTES) / (1024 * 1024)).toFixed(1);
        log(`${pct}%  ${mb}/128 MiB  page ${page}/${TOTAL_PAGES}  ` +
            `batch ${batchNum}/${totalBatches + Math.ceil(resumePage / PAGES_PER_BATCH)}  ` +
            `${(elapsed / 60).toFixed(1)} min  ETA ${(eta / 60).toFixed(1)} min`);
      }
    }

    // ── 6. Validation finale ──
    await writable.close();
    const finalFile = await fileHandle.getFile();
    const finalSize = finalFile.size;
    summary.pagesWritten = pagesWritten;
    summary.fileBytes = finalSize;
    summary.durationMin = +((performance.now() - startTime) / 60000).toFixed(1);

    if (finalSize >= 8) {
      const slice = await finalFile.slice(0, 8).arrayBuffer();
      const head = new Uint8Array(slice);
      summary.magic = MAGIC.every((b, i) => head[i] === b)
        ? 'OK' : Array.from(head).map(b => b.toString(16).padStart(2, '0')).join(' ');
    }
    summary.ok = finalSize === TOTAL_BYTES && summary.magic === 'OK';

    if (summary.ok) {
      log('%c✅ DUMP COMPLET — 128 MiB. Garde-le précieusement.',
          'color:#2E7D32;font-weight:bold;font-size:14px');
    } else {
      warn(`dump partiel : ${finalSize}/${TOTAL_BYTES} o. Relance → même fichier → reprise auto.`);
    }
    // auto-download du résumé JSON
    const blob = new Blob([JSON.stringify(summary, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'nand-dump-summary.json';
    a.click();
    URL.revokeObjectURL(a.href);
    log('résumé JSON téléchargé → nand-dump-summary.json');

  } finally {
    // restore vtable[3] (idempotent, au cas où erreur avant la boucle)
    try { if (origValue !== null) await write32(hookAddr, origValue); } catch (_) {}
    // restore debug flag
    if (debugFlagBefore === 0) {
      try {
        const dp = Math.floor(DEBUG_OFFSET / CONFIG_PAGE_BYTES), doff = DEBUG_OFFSET % CONFIG_PAGE_BYTES;
        await session.writeConfiguration(usb.ConfigurationView.Ram, dp, doff, new Uint8Array([0]));
      } catch (_) {}
    }
    try { await writable.close(); } catch (_) {} // no-op si déjà fermé
    try { await session.release(); } catch (_) {}
    try { await device.close(); } catch (_) {}
  }
})();
