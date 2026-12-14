// Minimal ELF32 little-endian symbol table reader (mods.elf from x70view).

export interface ElfSymbols {
  /** Global symbols first; a local name only when no global has it. */
  symbols: Map<string, number>;
  /** Names bound to more than one address (static functions in several units). */
  ambiguous: Set<string>;
}

export function readElfSymbols(bytes: Uint8Array): ElfSymbols {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== 0x7f454c46) throw new Error('not an ELF file');
  if (bytes[4] !== 1 || bytes[5] !== 1) throw new Error('mods.elf must be ELF32 little endian');
  const shoff = view.getUint32(0x20, true);
  const shentsize = view.getUint16(0x2e, true);
  const shnum = view.getUint16(0x30, true);
  const section = (i: number) => {
    const o = shoff + i * shentsize;
    return {
      type: view.getUint32(o + 4, true),
      offset: view.getUint32(o + 16, true),
      size: view.getUint32(o + 20, true),
      link: view.getUint32(o + 24, true),
      entsize: view.getUint32(o + 36, true),
    };
  };
  const symbols = new Map<string, number>();
  const globals = new Set<string>();
  const ambiguous = new Set<string>();
  const decoder = new TextDecoder();
  for (let i = 0; i < shnum; i++) {
    const s = section(i);
    if (s.type !== 2) continue; // SHT_SYMTAB
    const strtab = section(s.link);
    const entsize = s.entsize || 16;
    for (let o = s.offset; o + entsize <= s.offset + s.size; o += entsize) {
      const nameOffset = view.getUint32(o, true);
      const value = view.getUint32(o + 4, true);
      const global = bytes[o + 12] >> 4 !== 0; // STB_GLOBAL or STB_WEAK
      let end = strtab.offset + nameOffset;
      while (end < bytes.length && bytes[end] !== 0) end++;
      const name = decoder.decode(bytes.subarray(strtab.offset + nameOffset, end));
      if (!name) continue;
      const known = symbols.get(name);
      if (known !== undefined && known !== value) ambiguous.add(name);
      if (known === undefined || (global && !globals.has(name))) symbols.set(name, value);
      if (global) globals.add(name);
    }
  }
  return { symbols, ambiguous };
}
