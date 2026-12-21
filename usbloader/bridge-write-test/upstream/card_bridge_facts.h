/* X-T1 5.52 facts for the card bridge NAND bootloader that the FujiMod
 * catalog does not hold yet, with their sources.
 * research/xt1-card-bridge-startup.md holds the evidence.
 *
 * The device addresses, the SD card presence input, the DMA view of DRAM and
 * the bridge program's place in NAND come from the catalog instead: the block
 * builder writes them into card_bridge_catalog
 * (tools/sd_boot_v2_card_bridge_catalog.py). */
#ifndef CARD_BRIDGE_FACTS_H
#define CARD_BRIDGE_FACTS_H

/* Body wiring. Bridge reset: GPIO2.9, held low for 2 ms (0x00903f94). */
#define FACT_RESET_PORT 2u
#define FACT_RESET_PIN 9u
/* Clock domain 7 divider, clock block +0x1c: stock leaves it at row 8,
 * value 0, from 140 ms. */
#define FACT_DIVIDER_OFFSET 0x1cu
#define FACT_DIVIDER_MASK 0x7u
#define FACT_DIVIDER_VALUE 0x0u

/* NAND: one 128 KiB erase block per DMA read, as stock stage 1 reads
 * section 4. */
#define FACT_PAGES_PER_BLOCK 64u

/* Link values: configuration bytes 0x4341-0x4376 of the default
 * configuration image in block 7 (NAND 0xe0000). */
#define FACT_LINK_BLOCK 7u

#endif
