/* The board around the card bridge: its catalog addresses, the kernel timer
 * the driver's delay counts, and the bridge's clock and reset line. The NAND
 * bootloader and the RAM test (ram_test.c) share it. */
#ifndef CARD_BRIDGE_PLATFORM_H
#define CARD_BRIDGE_PLATFORM_H

#include <stdint.h>
#include "fm_card_bridge.h"

/* The bridge program in the camera's NAND: pages of a method 4 container that
 * lie in one erase block. Decoding them from a zero history and discarding
 * the first `skip` bytes gives the program. */
struct card_bridge_program {
    uint32_t block;
    uint32_t offset;
    uint32_t source_bytes;
    uint32_t skip;
    uint32_t bytes;
};

/* Filled from the FujiMod catalog: the body's board, then the firmware's
 * bridge program (tools/sd_boot_v2_card_bridge_catalog.py). */
struct card_bridge_catalog {
    struct FM_CardBridge board;
    uint32_t gpio;
    uint32_t clocks;
    uint32_t timers;
    uint32_t nand;
    uint32_t dram_bus; /* DRAM address 0 as DMA masters address it */
    struct card_bridge_program program;
};

extern const struct card_bridge_catalog card_bridge_catalog;

#define CARD_BRIDGE_REG(address) (*(volatile uint32_t *)(address))

/* Sets up the kernel timer FM_CardBridge_delayMicroseconds counts, as stock stage 1
 * does: from 0, without a reload, at 12 MHz / 64. */
void card_bridge_timer_start(void);

/* Powers the bridge's host clock and pulses the bridge's reset line, as stock
 * does before its host start-up. */
void card_bridge_prepare(void);

#endif
