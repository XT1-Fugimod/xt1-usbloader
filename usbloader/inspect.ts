// Stage 1, offline: describe the image and verify every hook against stock.
import type { ModImage } from './image.ts';
import { verifyHooks, type StockReference } from './stock.ts';
import { packetsFor } from './session.ts';
import { XT1 } from './xt1.ts';
import { hex } from './util.ts';

export function inspect(image: ModImage, stock: StockReference): { ok: boolean; report: Record<string, unknown> } {
  const hooks = verifyHooks(image, stock);
  const kinds: Record<string, number> = {};
  for (const h of image.hooks) kinds[`${h.phase}/${h.kind}/${h.siteKind}`] = (kinds[`${h.phase}/${h.kind}/${h.siteKind}`] ?? 0) + 1;
  const p = image.init;
  const report: Record<string, unknown> = {
    image: image.dir,
    imageSha256: image.imageSha256,
    target: image.target,
    firmwareSha256: image.firmwareSha256,
    builtUtc: image.builtUtc,
    mods: image.mods,
    regions: image.regions.map((r) => ({
      name: r.name,
      address: hex(r.address),
      end: hex(r.address + r.size),
      size: r.size,
      sha256: r.sha256,
      zeroInit: r.zeroInit,
      uploadPackets: Math.ceil(r.size / XT1.maxWrite),
      readbackPackets: Math.ceil(r.size / XT1.maxRead),
    })),
    entry: {
      earlyCall: hex(p.earlyCall),
      runBootRange: hex(p.runBootRange),
      FM_BootSettings: { start: hex(p.settings.start), records: p.settings.records },
      FM_BootScreenOn: { start: hex(p.screenOn.start), records: p.screenOn.records },
      FM_BootBackground: { start: hex(p.background.start), records: p.background.records },
    },
    hooks: {
      total: image.hooks.length,
      identical: image.hooks.filter((h) => h.old === h.new).length,
      byKind: kinds,
      byPhase: hooks.byPhase,
      sections: hooks.sections,
      failures: hooks.failures,
      warnings: hooks.warnings,
    },
    stock: {
      units: stock.units.map((u) => ({ name: u.name, address: hex(u.address), size: u.size })),
      dumps: stock.dumps.map((d) => ({ name: d.name, address: hex(d.address), size: d.size })),
      notes: stock.notes,
    },
    cost: { readbackPackets: packetsFor(image.regions), hookReadPackets: image.hooks.length },
    warnings: image.warnings,
  };
  return { ok: hooks.failures.length === 0, report };
}
