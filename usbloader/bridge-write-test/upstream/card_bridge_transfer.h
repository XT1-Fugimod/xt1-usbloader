/* The data command both halves of the driver issue. */
#ifndef FM_CARD_BRIDGE_TRANSFER_H
#define FM_CARD_BRIDGE_TRANSFER_H

#include <stdint.h>

/* A PIO data command of sectors 512-byte sectors. file holds the task file:
 * features, count, LBA low, mid and high, device and command. previous holds
 * the first five registers' high bytes for a 48-bit command, or is null.
 * Returns 0 or -1. */
int FM_CardBridge_transfer(uintptr_t host, const uint8_t *previous, const uint8_t *file,
                           uint16_t *buffer, uint32_t sectors, int write);

#endif
